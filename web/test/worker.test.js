// End-to-end tests of the Worker with a real signed Access JWT, a fake
// Access certs endpoint and a fake printer, all served by a mocked fetch.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import worker from '../src/worker.js';

const TEAM = 'https://example-team.cloudflareaccess.com';
const AUD = 'aud-tag-123';
const ENV = {
  TEAM_DOMAIN: TEAM, POLICY_AUD: AUD, PRINTER_URL: 'https://printer.example.com', PRINTER_NAME: 'Test',
  ACCESS_CLIENT_ID: 'id.access', ACCESS_CLIENT_SECRET: 'secret', MAX_NOZZLE_TEMP: '260',
  ASSETS: { fetch: async () => new Response('<html>ui</html>', { headers: { 'content-type': 'text/html' } }) },
};
let good, wrongAud, otherKey;
const printerCalls = [];
const fake = { klippy: 'ready', print: 'standby', nozzle: 22, slow: false };

before(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const stranger = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  const sign = (key, aud) => new SignJWT({ email: 'john@example.com' })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(TEAM).setAudience(aud)
    .setIssuedAt().setExpirationTime('1h').sign(key);
  good = await sign(privateKey, AUD);
  wrongAud = await sign(privateKey, 'someone-else');
  otherKey = await sign(stranger.privateKey, AUD);
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
    if (url.startsWith(ENV.PRINTER_URL)) {
      printerCalls.push({ url, method: init.method, headers: new Headers(init.headers), body: init.body });
      if (url.includes('/printer/objects/query?webhooks&print_stats&extruder')) {
        return Response.json({ result: { status: { webhooks: { state: fake.klippy }, print_stats: { state: fake.print, filename: '' }, extruder: { temperature: fake.nozzle } } } });
      }
      if (fake.slow && url.includes('/printer/gcode/script')) return new Response('timeout', { status: 524 });
      return Response.json({ result: 'ok' });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
});

const call = (path, { token = good, method = 'GET', headers = {}, env = ENV, body } = {}) => {
  const h = new Headers(headers);
  if (token) h.set('cf-access-jwt-assertion', token);
  return worker.fetch(new Request(`https://remote.example.workers.dev${path}`, { method, headers: h, body }), env);
};

test('stays locked until Access settings exist', async () => {
  const res = await call('/', { env: { ...ENV, TEAM_DOMAIN: '' } });
  assert.equal(res.status, 503);
  assert.match(await res.text(), /TEAM_DOMAIN/);
});

test('rejects requests without a valid Access login', async () => {
  assert.equal((await call('/', { token: null })).status, 403);
  assert.equal((await call('/api/me', { token: 'not.a.jwt' })).status, 403);
  assert.equal((await call('/api/me', { token: wrongAud })).status, 403);
  assert.equal((await call('/api/me', { token: otherKey })).status, 403);
  assert.equal(printerCalls.length, 0);
});

test('serves the UI and identity to a signed-in user', async () => {
  const page = await call('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const me = await (await call('/api/me')).json();
  assert.equal(me.email, 'john@example.com');
  assert.equal(me.limits.maxNozzle, 260);
});

test('relays allowed calls with the service token', async () => {
  const res = await call('/api/printer/objects/query?print_stats&extruder');
  assert.equal(res.status, 200);
  const last = printerCalls.at(-1);
  assert.equal(last.url, 'https://printer.example.com/printer/objects/query?print_stats&extruder');
  assert.equal(last.headers.get('cf-access-client-id'), 'id.access');
  assert.equal(last.headers.get('cf-access-jwt-assertion'), null, 'user JWT must not be forwarded');
});

test('blocks writes without the page header, unknown calls and hot targets', async () => {
  const before = printerCalls.length;
  assert.equal((await call('/api/printer/print/pause', { method: 'POST' })).status, 403);
  assert.equal((await call('/api/machine/reboot', { method: 'POST', headers: { 'x-klipper-remote': '1' } })).status, 403);
  const hot = await call(`/api/printer/gcode/script?script=${encodeURIComponent('SET_HEATER_TEMPERATURE HEATER=extruder TARGET=280')}`,
    { method: 'POST', headers: { 'x-klipper-remote': '1' } });
  assert.equal(hot.status, 403);
  assert.match((await hot.json()).error.message, /260/);
  assert.equal(printerCalls.length, before, 'nothing reached the printer');
  const ok = await call('/api/printer/print/pause', { method: 'POST', headers: { 'x-klipper-remote': '1' } });
  assert.equal(ok.status, 200);
});

test('relays upload chunks buffered, with their checksum, and refuses oversize ones', async () => {
  const id = 'a'.repeat(32), sha = 'b'.repeat(64), w = { 'x-klipper-remote': '1' };
  const chunk = new Uint8Array(1024).fill(7);
  const res = await call(`/api/klipper-tunnel/upload/${id}/0?sha256=${sha}`, { method: 'PUT', headers: w, body: chunk });
  assert.equal(res.status, 200);
  const last = printerCalls.at(-1);
  assert.equal(last.url, `https://printer.example.com/klipper-tunnel/upload/${id}/0?sha256=${sha}`);
  assert.ok(last.body instanceof ArrayBuffer && last.body.byteLength === 1024, 'chunk is buffered, so it has a length');
  const before = printerCalls.length;
  const big = await call(`/api/klipper-tunnel/upload/${id}/1?sha256=${sha}`,
    { method: 'PUT', headers: { ...w, 'content-length': String(65 * 1024 * 1024) }, body: chunk });
  assert.equal(big.status, 413);
  assert.equal((await call(`/api/klipper-tunnel/upload/${id}/1`, { method: 'PUT', headers: w, body: chunk })).status, 400);
  assert.equal(printerCalls.length, before, 'refused chunks never reach the printer');
});

test('light switch is advertised and relayed only when LIGHT_LED is set', async () => {
  const env = { ...ENV, LIGHT_LED: 'led' };
  const me = await (await call('/api/me', { env })).json();
  assert.equal(me.limits.light, 'led');
  assert.equal((await (await call('/api/me')).json()).limits.light, '');
  const w = { 'x-klipper-remote': '1' };
  const on = await call('/api/printer/gcode/script?script=' + encodeURIComponent('SET_LED LED=led WHITE=1'), { method: 'POST', headers: w, env });
  assert.equal(on.status, 200);
  assert.match(decodeURIComponent(printerCalls.at(-1).url), /SET_LED LED=led WHITE=1$/);
  const off = await call('/api/printer/gcode/script?script=' + encodeURIComponent('SET_LED LED=led WHITE=0'), { method: 'POST', headers: w });
  assert.equal(off.status, 403, 'refused when no light is configured');
});

const MACRO_ENV = { ...ENV, CLEAR_MACRO: 'DEMOLDING', GAP_UP_MACRO: 'Y_Offset_UP', GAP_DOWN_MACRO: 'Y_Offset_DOWN', LOAD_MACRO: 'LOAD_FILAMENT', UNLOAD_MACRO: 'UNLOAD_FILAMENT' };
const gcode = (script, env = MACRO_ENV) => call('/api/printer/gcode/script?script=' + encodeURIComponent(script), { method: 'POST', headers: { 'x-klipper-remote': '1' }, env });
const sentScripts = () => printerCalls.filter((c) => c.url.includes('/printer/gcode/script')).map((c) => decodeURIComponent(c.url.split('script=')[1]));

test('belt and filament macros check the live printer first', async () => {
  Object.assign(fake, { klippy: 'ready', print: 'printing', nozzle: 210 });
  assert.equal((await gcode('DEMOLDING')).status, 409, 'no belt roll mid-print');
  assert.equal((await gcode('UNLOAD_FILAMENT')).status, 409);
  assert.equal((await gcode('Y_Offset_UP')).status, 200, 'first-layer nudges are meant for mid-print');
  Object.assign(fake, { print: 'standby', nozzle: 25 });
  const cold = await gcode('LOAD_FILAMENT');
  assert.equal(cold.status, 409);
  assert.match((await cold.json()).error.message, /180/);
  Object.assign(fake, { nozzle: 205 });
  assert.equal((await gcode('LOAD_FILAMENT')).status, 200);
  assert.equal((await gcode('DEMOLDING')).status, 200);
  Object.assign(fake, { klippy: 'shutdown' });
  assert.equal((await gcode('DEMOLDING')).status, 409);
  Object.assign(fake, { klippy: 'ready' });
  assert.deepEqual(sentScripts().slice(-3), ['Y_Offset_UP', 'LOAD_FILAMENT', 'DEMOLDING']);
});

test('macros are refused unless configured', async () => {
  assert.equal((await gcode('DEMOLDING', ENV)).status, 403);
  assert.equal((await gcode('FIRMWARE_RESTART')).status, 403);
  assert.equal((await gcode('DEMOLDING\nG28')).status, 403);
});

test('long macros that hit the 100 s origin limit report running, not failure', async () => {
  fake.slow = true;
  const res = await gcode('UNLOAD_FILAMENT');
  fake.slow = false;
  assert.equal(res.status, 202);
  assert.equal((await res.json()).result, 'running');
});

test('watch endpoints need bindings, a header, and the license before enabling', async () => {
  assert.equal((await call('/api/watch')).status, 501);
  const kv = new Map();
  const env = { ...MACRO_ENV, NTFY_TOPIC: 'topic-x',
    STATE: { get: async (k, t) => (kv.has(k) ? (t === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null), put: async (k, v) => { kv.set(k, v); } },
    AI: { run: async () => ({ response: '{"spaghetti": false, "confidence": 0.9, "reason": "clean"}' }) } };
  const w = { 'x-klipper-remote': '1' };
  assert.equal((await call('/api/watch/enable?on=1', { method: 'POST', headers: w, env })).status, 409, 'license first');
  assert.equal((await call('/api/watch/agree', { method: 'POST', env })).status, 403, 'header required');
  assert.equal((await call('/api/watch/agree', { method: 'POST', headers: w, env })).status, 200);
  const on = await (await call('/api/watch/enable?on=1', { method: 'POST', headers: w, env })).json();
  assert.equal(on.result.enabled, true);
  const me = await (await call('/api/me', { env })).json();
  assert.deepEqual(me.watch, { alerts: true, channels: ['ntfy'], detect: true, every: 5 });
  assert.equal(me.limits.macros.clear, 'DEMOLDING');
  const bad = await call('/api/watch/camera?snapshot=' + encodeURIComponent('/printer/print/cancel'), { method: 'POST', headers: w, env });
  assert.equal(bad.status, 400, 'only webcam snapshot paths');
  assert.equal((await call('/api/watch/camera?snapshot=%2Fwebcam2%2F%3Faction%3Dsnapshot', { method: 'POST', env })).status, 403, 'header required');
  const cam = await (await call('/api/watch/camera?snapshot=' + encodeURIComponent('/webcam2/?action=snapshot'), { method: 'POST', headers: w, env })).json();
  assert.equal(cam.result.cam, '/webcam2/?action=snapshot');
  assert.equal((await (await call('/api/watch', { env })).json()).result.cam, '/webcam2/?action=snapshot', 'remembered');
});

test('remembers the loaded filament in KV, never touching the printer', async () => {
  const kv = new Map();
  const env = { ...ENV, STATE: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => kv.set(k, v) } };
  const before = printerCalls.length;
  assert.equal((await (await call('/api/filament', { env })).json()).result.type, null);
  assert.equal((await call('/api/filament?type=PETG', { env, method: 'POST' })).status, 403, 'needs the page header');
  const hdr = { 'x-klipper-remote': '1' };
  assert.equal((await call('/api/filament?type=<script>', { env, method: 'POST', headers: hdr })).status, 400);
  const ok = await (await call('/api/filament?type=PETG', { env, method: 'POST', headers: hdr })).json();
  assert.deepEqual(ok.result, { type: 'PETG', saved: true });
  assert.equal((await (await call('/api/filament', { env })).json()).result.type, 'PETG');
  assert.equal((await call('/api/filament', { env, token: wrongAud })).status, 403, 'still behind Access');
  assert.equal(printerCalls.length, before);
});

test('the live switch is behind Access and the page header, and never touches the printer unless only-while-printing', async () => {
  const kv = new Map();
  const env = { ...ENV, LIVE_URL: 'https://live.example.com', STATE: { get: async (k, t) => (kv.has(k) ? (t === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null), put: async (k, v) => { kv.set(k, v); } } };
  assert.equal((await call('/api/live', { env, token: wrongAud })).status, 403, 'Access required');
  assert.equal((await call('/api/live?on=1&cams=1,2', { env, method: 'POST' })).status, 403, 'page header required');
  const hdr = { 'x-klipper-remote': '1' };
  const before = printerCalls.length;
  const on = await (await call('/api/live?on=1&only=0&cams=1,2,9', { env, method: 'POST', headers: hdr })).json();
  assert.deepEqual(on.result, { on: true, onlyPrinting: false, cams: ['1', '2'], active: true });
  assert.equal(printerCalls.length, before);
  assert.equal((await (await call('/api/live', { env })).json()).result.active, true);
  const off = await (await call('/api/live?on=0&cams=1,2', { env, method: 'POST', headers: hdr })).json();
  assert.equal(off.result.active, false);
  const me = await (await call('/api/me', { env })).json();
  assert.deepEqual(me.live, { available: true, url: 'https://live.example.com' });
});
