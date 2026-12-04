import test from 'node:test';
import assert from 'node:assert/strict';
import live, { CAMERAS, resetLive, tokenFrom } from '../live/src/live.js';

const P = 'https://printer.example.com';
let calls, kv, jpeg;
const env = (over = {}) => ({
  PRINTER_URL: P, LIVE_CLIENT_ID: 'live-id', LIVE_CLIENT_SECRET: 'live-secret', LIVE_FPS: '2',
  STATE: { get: async (k, t) => (kv.has(k) ? (t === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null) },
  ...over,
});
const get = (path, init = {}, e = env()) => live.fetch(new Request('https://live.example.com' + path, init), e, { waitUntil() {} });

test.beforeEach(() => {
  resetLive();
  calls = [];
  kv = new Map([['live', JSON.stringify({ on: true, active: true, cams: ['1', '2'] })]]);
  jpeg = new Uint8Array(500).fill(9);
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers) });
    return new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } });
  };
});

test('only the two fixed snapshot paths ever reach the printer', async () => {
  const tries = ['/1.jpg', '/2.jpg', '/1.jpg?x=../../printer/print/start', '/printer/print/cancel', '/api/printer/gcode/script?script=G28',
    '/cam/webcam/?action=stream', '/3.jpg', '/1/../../server/files', '/%2e%2e/printer', '//printer.example.com/printer/emergency_stop',
    '/1.jpg/../../machine/reboot', '/webcam/?action=snapshot'];
  for (const p of tries) { resetLive(); await get(p); }
  const reached = [...new Set(calls.map((c) => c.url))].sort();
  assert.deepEqual(reached, [P + CAMERAS[1], P + CAMERAS[2]].sort());
});

test('anything but a camera address is 404, and only GET/HEAD are allowed', async () => {
  assert.equal((await get('/printer/print/cancel')).status, 404);
  assert.equal((await get('/')).status, 404);
  assert.equal((await get('/1.jpg', { method: 'POST', body: 'x' })).status, 405);
  assert.equal((await get('/1', { method: 'DELETE' })).status, 405);
  assert.equal(calls.length, 0);
});

test('a snapshot is a JPEG with only safe headers, and uses the live service token', async () => {
  const r = await get('/2.jpg');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/jpeg');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('set-cookie'), null);
  assert.equal(calls[0].headers.get('CF-Access-Client-Id'), 'live-id');
  assert.equal(calls[0].headers.get('X-Api-Key'), null, 'never sends a Moonraker key');
});

test('off air: the printer is never contacted', async () => {
  for (const v of [null, { on: false, active: false, cams: ['1', '2'] }, { on: true, active: false, cams: ['1'] }, 'garbage']) {
    resetLive(); kv = new Map(v == null ? [] : [['live', typeof v === 'string' ? v : JSON.stringify(v)]]);
    const r = await get('/1.jpg');
    assert.equal(r.headers.get('content-type'), 'image/svg+xml');
    assert.match(await r.text(), /off air/);
  }
  resetLive(); kv = new Map([['live', JSON.stringify({ on: true, active: true, cams: ['2'] })]]);
  assert.match(await (await get('/1.jpg')).text(), /off air/, 'camera 1 not selected');
  assert.equal(calls.length, 0);
});

test('a login page or anything that is not a JPEG is never passed on', async () => {
  globalThis.fetch = async (url) => { calls.push({ url }); return new Response('<html>Sign in</html>', { status: 302, headers: { location: 'https://team.cloudflareaccess.com/login', 'content-type': 'text/html' } }); };
  const r = await get('/1.jpg');
  assert.equal(r.headers.get('content-type'), 'image/svg+xml');
  assert.doesNotMatch(await r.text(), /Sign in|cloudflareaccess/);
  resetLive();
  globalThis.fetch = async () => new Response('{"result":"secret"}', { headers: { 'content-type': 'application/json' } });
  assert.match(await (await get('/2.jpg')).text(), /unavailable/);
});

test('many viewers share frames: the printer sees about FPS requests, not one per viewer', async () => {
  for (let i = 0; i < 50; i++) await get('/1.jpg');
  assert.equal(calls.length, 1);
});

test('PRINTER_URL must be a bare https origin', async () => {
  for (const bad of ['http://printer.example.com', 'https://printer.example.com/evil?', '', 'javascript:alert(1)']) {
    resetLive(); calls = [];
    const r = await get('/1.jpg', {}, env({ PRINTER_URL: bad }));
    assert.match(await r.text(), /unavailable/);
    assert.equal(calls.length, 0, bad);
  }
});

test('the stream is MJPEG and stops when the camera goes off air', async () => {
  const r = await get('/1');
  assert.match(r.headers.get('content-type'), /^multipart\/x-mixed-replace; boundary=frame/);
  const reader = r.body.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /--frame\r\nContent-Type: image\/jpeg/);
  kv.set('live', JSON.stringify({ on: false, active: false, cams: [] })); resetLive();
  let done = false;
  for (let i = 0; i < 20 && !done; i++) done = (await reader.read()).done;
  assert.ok(done, 'stream ended after going off air');
});

test('token values pasted as header lines, quoted or swapped still work', async () => {
  const id = '0123456789abcdef0123456789abcdef.access', secret = 'f'.repeat(64);
  assert.deepEqual(tokenFrom({ LIVE_CLIENT_ID: `CF-Access-Client-Id: ${id}`, LIVE_CLIENT_SECRET: ` cf-access-client-secret:  "${secret}" ` }), { id, secret });
  assert.deepEqual(tokenFrom({ LIVE_CLIENT_ID: secret, LIVE_CLIENT_SECRET: id }), { id, secret }, 'swapped');
  await get('/1.jpg', {}, env({ LIVE_CLIENT_ID: `CF-Access-Client-Id: ${id}`, LIVE_CLIENT_SECRET: secret }));
  assert.equal(calls[0].headers.get('CF-Access-Client-Id'), id);
});
