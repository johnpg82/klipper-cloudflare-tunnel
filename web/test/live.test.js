import test from 'node:test';
import assert from 'node:assert/strict';
import live, { CAMERAS, resetLive, tokenFrom } from '../live/src/live.js';

const P = 'https://printer.example.com';
const B = 'https://printer-bambu.example.com';
const UPSTREAM = { 1: P + CAMERAS[1].path, 2: P + CAMERAS[2].path, 3: B + CAMERAS[3].path };
let calls, kv, jpeg;
const env = (over = {}) => ({
  PRINTER_URL: P, BAMBU_URL: B, LIVE_CLIENT_ID: 'live-id', LIVE_CLIENT_SECRET: 'live-secret', LIVE_FPS: '2',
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

test('only the fixed snapshot paths ever reach the cameras', async () => {
  kv = new Map([['live', JSON.stringify({ on: true, active: true, cams: ['1', '2', '3'] })]]);
  const tries = ['/1.jpg', '/2.jpg', '/3.jpg', '/1.jpg?x=../../printer/print/start', '/printer/print/cancel', '/api/printer/gcode/script?script=G28',
    '/cam/webcam/?action=stream', '/1/../../server/files', '/%2e%2e/printer', '//printer.example.com/printer/emergency_stop',
    '/1.jpg/../../machine/reboot', '/webcam/?action=snapshot', '/3.jpg?src=other', '/3.jpg/../../api/config', '/api/streams',
    '/3.jpg?src=evil&url=https://evil.example/x.jpg'];
  for (const p of tries) { resetLive(); await get(p); }
  const reached = [...new Set(calls.map((c) => c.url))].sort();
  assert.deepEqual(reached, [UPSTREAM[1], UPSTREAM[2], UPSTREAM[3]].sort());
});

test('anything but a camera address is 404, and only GET/HEAD are allowed', async () => {
  assert.equal((await get('/printer/print/cancel')).status, 404);
  assert.equal((await get('/')).status, 404);
  assert.equal((await get('/1.jpg', { method: 'POST', body: 'x' })).status, 405);
  assert.equal((await get('/1', { method: 'DELETE' })).status, 405);
  assert.equal((await get('/4.jpg')).status, 404);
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

test('camera 3 comes from its own host, cameras 1 and 2 from the printer', async () => {
  kv = new Map([['live', JSON.stringify({ on: true, active: true, cams: ['1', '2', '3'] })]]);
  await get('/1.jpg'); resetLive();
  await get('/2.jpg'); resetLive();
  await get('/3.jpg');
  assert.deepEqual(calls.map((c) => c.url), [UPSTREAM[1], UPSTREAM[2], UPSTREAM[3]]);
  assert.equal(calls[2].headers.get('CF-Access-Client-Id'), 'live-id');
});

test('camera 3 is off air and never contacted unless selected and switched on', async () => {
  for (const v of [{ on: true, active: true, cams: ['1', '2'] }, { on: true, active: false, cams: ['3'] }, { on: false, active: false, cams: ['3'] }]) {
    resetLive(); kv = new Map([['live', JSON.stringify(v)]]);
    const r = await get('/3.jpg');
    assert.equal(r.headers.get('content-type'), 'image/svg+xml');
    assert.match(await r.text(), /off air/);
  }
  assert.equal(calls.length, 0);
});

test('camera 3 answers that are not a JPEG show unavailable, and redirects are not followed', async () => {
  kv = new Map([['live', JSON.stringify({ on: true, active: true, cams: ['3'] })]]);
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), redirect: init?.redirect });
    return new Response('<html>Sign in</html>', { status: 302, headers: { location: 'https://team.cloudflareaccess.com/login', 'content-type': 'text/html' } });
  };
  const r = await get('/3.jpg');
  assert.equal(r.headers.get('content-type'), 'image/svg+xml');
  assert.doesNotMatch(await r.text(), /Sign in|cloudflareaccess/);
  assert.equal(calls[0].redirect, 'manual');
  resetLive();
  globalThis.fetch = async () => new Response('{"result":"secret"}', { headers: { 'content-type': 'application/json' } });
  assert.match(await (await get('/3.jpg')).text(), /unavailable/);
});

test('BAMBU_URL must be a bare https origin too', async () => {
  kv = new Map([['live', JSON.stringify({ on: true, active: true, cams: ['3'] })]]);
  for (const bad of ['http://printer-bambu.example.com', 'https://printer-bambu.example.com/api?x', '', 'javascript:alert(1)']) {
    resetLive(); calls = [];
    const r = await get('/3.jpg', {}, env({ BAMBU_URL: bad }));
    assert.match(await r.text(), /unavailable/);
    assert.equal(calls.length, 0, bad);
  }
});
