import test from 'node:test';
import assert from 'node:assert/strict';
import { handleUpdate, poll, stateButtons, makeButton } from '../src/telegram.js';
import { notifyTelegram } from '../src/watch.js';

const P = 'https://printer.example.com';
const CHAT = '424242';
let kv, sent, printerCalls, st, files, tgUpdates;

const env = (over = {}) => ({
  PRINTER_URL: P, ACCESS_CLIENT_ID: 'id', ACCESS_CLIENT_SECRET: 'sec', PRINTER_NAME: 'IR3',
  TELEGRAM_BOT_TOKEN: 'BOT', TELEGRAM_CHAT_ID: CHAT, CLEAR_MACRO: 'DEMOLDING',
  STATE: {
    get: async (k, t) => (kv.has(k) ? (t === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
    put: async (k, v) => { kv.set(k, v); },
    delete: async (k) => { kv.delete(k); },
  },
  ...over,
});
const jpeg = new Uint8Array(300).fill(1);

test.beforeEach(() => {
  kv = new Map([['filament', 'PETG']]);
  sent = []; printerCalls = []; tgUpdates = [];
  st = { state: 'standby', filename: '', klippy: 'ready' };
  files = [{ path: 'old.gcode', modified: 1 }, { path: 'balls_PETG.gcode', modified: 3 }, { path: 'cube_PLA.gcode', modified: 2 }, { path: '.hidden.gcode', modified: 9 }, { path: 'notes.txt', modified: 9 }];
  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    if (url.startsWith('https://api.telegram.org/botBOT/')) {
      const method = url.split('/').pop();
      let body = init.body;
      if (typeof body === 'string') body = JSON.parse(body);
      else if (body instanceof FormData) body = Object.fromEntries([...body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '<file>']));
      if (method === 'getUpdates') {
        const u = tgUpdates.filter((x) => x.update_id >= (body.offset || 0));
        tgUpdates = [];
        return Response.json({ ok: true, result: u });
      }
      sent.push({ method, body });
      return Response.json({ ok: true, result: {} });
    }
    assert.ok(url.startsWith(P), 'only the printer and Telegram are contacted: ' + url);
    const path = url.slice(P.length);
    printerCalls.push(`${init.method || 'GET'} ${path}`);
    if (path.startsWith('/printer/objects/query')) {
      return Response.json({ result: { status: {
        webhooks: { state: st.klippy }, print_stats: { state: st.state, filename: st.filename, print_duration: 600 },
        extruder: { temperature: 240, target: 240 }, heater_bed: { temperature: 75, target: 75 }, display_status: { progress: 0.5 } } } });
    }
    if (path === '/server/webcams/list') return Response.json({ result: { webcams: [{ name: '1', enabled: true, snapshot_url: '/webcam/?action=snapshot' }] } });
    if (path.startsWith('/webcam')) return new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } });
    if (path.startsWith('/server/files/list')) return Response.json({ result: files });
    if (path.startsWith('/server/files/metadata')) return Response.json({ result: { filament_type: /PLA/.test(path) ? 'PLA' : 'PETG', first_layer_extr_temp: 240, first_layer_bed_temp: 80 } });
    if (path.startsWith('/printer/print/') || path.startsWith('/printer/gcode/script')) return Response.json({ result: 'ok' });
    return new Response('nope', { status: 404 });
  };
});

const me = { id: Number(CHAT), type: 'private' };
const msg = (text, chat = me) => ({ update_id: 1, message: { message_id: 5, chat, from: { id: chat.id }, text } });
const tap = (data, chat = me) => ({ update_id: 2, callback_query: { id: 'cb', data, from: { id: chat.id }, message: { message_id: 7, chat } } });
const lastText = () => [...sent].reverse().find((s) => s.method === 'sendMessage' || s.method === 'sendPhoto')?.body;
const buttonsIn = (body) => {
  const m = body?.reply_markup;
  const k = typeof m === 'string' ? JSON.parse(m) : m;
  return (k?.inline_keyboard || []).flat();
};
const press = async (label) => {
  const b = buttonsIn(lastText()).find((x) => x.text.includes(label));
  assert.ok(b, `button "${label}" shown`);
  return handleUpdate(env(), tap(b.callback_data));
};

test('strangers, other chats and groups are ignored: nothing reaches the printer', async () => {
  for (const chat of [{ id: 999, type: 'private' }, { id: Number(CHAT), type: 'group' }, { id: -100123, type: 'supergroup' }]) {
    assert.equal(await handleUpdate(env(), msg('/print', chat)), 'ignored');
    assert.equal(await handleUpdate(env(), tap('k:abcdefghijkl', chat)), 'ignored');
  }
  assert.equal(printerCalls.length, 0);
  assert.equal(sent.length, 0);
});

test('/status sends the camera photo with buttons that fit the state', async () => {
  st = { state: 'printing', filename: 'balls_PETG.gcode', klippy: 'ready' };
  await handleUpdate(env(), msg('/status'));
  const b = lastText();
  assert.equal(sent.at(-1).method, 'sendPhoto');
  assert.match(b.caption, /printing[\s\S]*balls_PETG\.gcode[\s\S]*50%/);
  assert.deepEqual(buttonsIn(b).map((x) => x.text.replace(/^\W+\s*/, '')), ['Pause', 'Cancel…', 'Photo', 'Status']);
});

test('/print lists newest G-code files, then asks before starting', async () => {
  await handleUpdate(env(), msg('/print'));
  assert.deepEqual(buttonsIn(lastText()).map((x) => x.text), ['balls_PETG.gcode', 'cube_PLA.gcode', 'old.gcode']);
  await press('balls_PETG');
  assert.match(lastText().text, /Print balls_PETG\.gcode\?[\s\S]*Sliced for: PETG[\s\S]*Loaded: PETG/);
  assert.ok(!printerCalls.some((c) => c.startsWith('POST')), 'picking a file starts nothing');
  await press('Start print');
  assert.ok(printerCalls.includes('POST /printer/print/start?filename=balls_PETG.gcode'));
});

test('a filament mismatch is spelled out and the button says "Start anyway"', async () => {
  await handleUpdate(env(), msg('/print'));
  await press('cube_PLA');
  assert.match(lastText().text, /sliced for PLA but PETG is loaded/);
  assert.ok(buttonsIn(lastText()).some((b) => b.text.includes('Start anyway')));
});

test('no start while something is printing, even with a valid button', async () => {
  await handleUpdate(env(), msg('/print'));
  await press('balls_PETG');
  st = { state: 'printing', filename: 'other.gcode', klippy: 'ready' };
  await press('Start print');
  assert.ok(!printerCalls.some((c) => c.includes('/print/start')));
  assert.match(lastText().text, /Not while a print is running/);
});

test('buttons work once; forged or expired codes do nothing', async () => {
  await handleUpdate(env(), msg('/print'));
  await press('balls_PETG');
  const start = buttonsIn(lastText()).find((x) => x.text.includes('Start print'));
  await handleUpdate(env(), tap(start.callback_data));
  const before = printerCalls.filter((c) => c.includes('/print/start')).length;
  st = { state: 'standby', filename: '', klippy: 'ready' };
  assert.equal(await handleUpdate(env(), tap(start.callback_data)), 'expired', 'second tap');
  for (const forged of ['k:zzzzzzzzzzzz', 'start', '/printer/print/start', 'k:../../x']) assert.equal(await handleUpdate(env(), tap(forged)), 'expired');
  assert.equal(printerCalls.filter((c) => c.includes('/print/start')).length, before);
});

test('cancel needs a second tap, and only cancels the print it asked about', async () => {
  st = { state: 'printing', filename: 'balls_PETG.gcode', klippy: 'ready' };
  await handleUpdate(env(), msg('/cancel'));
  assert.ok(!printerCalls.some((c) => c.includes('/print/cancel')), 'asks first');
  const yes = buttonsIn(lastText()).find((b) => b.text.includes('Yes, cancel'));
  st = { state: 'printing', filename: 'a_different_print.gcode', klippy: 'ready' };
  await handleUpdate(env(), tap(yes.callback_data));
  assert.ok(!printerCalls.some((c) => c.includes('/print/cancel')), 'print changed: nothing cancelled');
  st = { state: 'printing', filename: 'balls_PETG.gcode', klippy: 'ready' };
  await handleUpdate(env(), msg('/cancel'));
  await press('Yes, cancel');
  assert.ok(printerCalls.includes('POST /printer/print/cancel'));
});

test('belt roll asks first and refuses while printing', async () => {
  await handleUpdate(env(), msg('/belt'));
  const roll = buttonsIn(lastText()).find((b) => b.text.includes('Roll the belt'));
  st = { state: 'printing', filename: 'x.gcode', klippy: 'ready' };
  await handleUpdate(env(), tap(roll.callback_data));
  assert.ok(!printerCalls.some((c) => c.includes('gcode/script')));
  st = { state: 'standby', filename: '', klippy: 'ready' };
  await handleUpdate(env(), msg('/belt'));
  await press('Roll the belt');
  assert.ok(printerCalls.includes('POST /printer/gcode/script?script=DEMOLDING'));
});

test('poll handles updates, saves the offset, and stops before the next cron run', async () => {
  tgUpdates = [{ ...msg('/photo'), update_id: 41 }, { ...msg('hello'), update_id: 42 }];
  const t0 = Date.now();
  const r = await poll(env(), t0 + 4500);
  assert.equal(r.handled, 2);
  assert.equal(kv.get('tg:offset'), '43');
  assert.ok(Date.now() - t0 < 4500);
  assert.equal((await poll(env({ TELEGRAM_COMMANDS: 'off' }))).skipped, true);
});

test('alerts carry state buttons when commands are on', async () => {
  await notifyTelegram(env(), { title: 'IR3: paused', message: 'x.gcode', priority: 4, print: 'paused' });
  assert.deepEqual(buttonsIn(lastText()).map((b) => b.text.replace(/^\W+\s*/, '')), ['Resume', 'Cancel…', 'Photo', 'Status']);
  sent = [];
  await notifyTelegram(env({ TELEGRAM_COMMANDS: 'off' }), { title: 'IR3: paused', message: 'x.gcode', priority: 4, print: 'paused' });
  assert.equal(buttonsIn(lastText()).length, 0);
});

test('button codes are random and short enough for Telegram (64 bytes)', async () => {
  const a = await makeButton(env(), 'x', { a: 'status' });
  const b = await makeButton(env(), 'x', { a: 'status' });
  assert.notEqual(a.callback_data, b.callback_data);
  assert.ok(Buffer.byteLength(a.callback_data) <= 64);
  assert.ok((await stateButtons(env(), 'standby')).inline_keyboard.flat().length >= 3);
});
