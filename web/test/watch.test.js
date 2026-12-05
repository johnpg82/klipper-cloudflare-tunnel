// Tests for alerts and the spaghetti watch, with a fake printer, KV, AI and ntfy.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { alertFor, checkSnapshot, isSnapshotPath, notify, parseVerdict, resetImageFormat, snapshotFor, tick, watchSettings } from '../src/watch.js';

const P = 'https://printer.example.com';
let printer, sent, pauses, kvWrites, aiAnswer, kv, tg, snapshot;

const env = () => ({
  PRINTER_URL: P, PRINTER_NAME: 'IR3', NTFY_TOPIC: 'secret-topic', CONTROLLER_URL: 'https://printer2.example.com',
  ACCESS_CLIENT_ID: 'id', ACCESS_CLIENT_SECRET: 's',
  STATE: {
    get: async (k, t) => (kv.has(k) ? (t === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
    put: async (k, v) => { kvWrites++; kv.set(k, v); },
  },
  AI: { run: async (model, input) => {
    const parts = input.messages?.[0]?.content;
    assert.ok(Array.isArray(parts), 'image sent inside the user message');
    assert.match(parts.find((p) => p.type === 'image_url').image_url.url, /^data:image\/jpeg;base64,/);
    return { response: aiAnswer };
  } },
});

beforeEach(() => {
  printer = { online: true, klippy: 'ready', print: 'standby', file: '', duration: 0 };
  sent = []; tg = []; pauses = 0; kvWrites = 0; kv = new Map(); resetImageFormat();
  snapshot = { type: 'image/jpeg', body: new Uint8Array(400).fill(7) };
  aiAnswer = '{"spaghetti": false, "confidence": 0.9, "reason": "looks fine"}';
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.startsWith('https://api.telegram.org/botTOKEN/')) {
      const isPhoto = url.endsWith('/sendPhoto');
      const body = isPhoto ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : `blob:${v.type}:${v.size}`])) : JSON.parse(init.body);
      tg.push({ method: url.split('/').pop(), body });
      return Response.json({ ok: true });
    }
    if (url.startsWith('https://ntfy.sh/')) {
      sent.push({ url, method: init.method, headers: init.headers, body: init.body });
      return new Response('{}');
    }
    if (!printer.online) throw new Error('tunnel down');
    assert.equal(new Headers(init.headers).get('CF-Access-Client-Id'), 'id', 'service token sent');
    if (url === `${P}/printer/objects/query?webhooks&print_stats&extruder`) {
      return Response.json({ result: { status: { webhooks: { state: printer.klippy, state_message: 'Shutdown due to webhooks request\nmore' },
        print_stats: { state: printer.print, filename: printer.file, print_duration: printer.duration, message: '' }, extruder: { temperature: 200 } } } });
    }
    if (url === `${P}/webcam/?action=snapshot`) return new Response(snapshot.body, { headers: { 'content-type': snapshot.type } });
    if (url === `${P}/webcam2/?action=snapshot`) { printer.cam2 = (printer.cam2 || 0) + 1; return new Response(snapshot.body, { headers: { 'content-type': snapshot.type } }); }
    if (url === `${P}/printer/print/pause`) { pauses++; printer.print = 'paused'; return Response.json({ result: 'ok' }); }
    throw new Error(`unexpected ${url}`);
  };
});

test('state changes become alerts; the first run only remembers', () => {
  const base = { online: true, klippy: 'ready', print: 'standby', file: 'cube.gcode' };
  assert.equal(alertFor(null, base), null);
  const t = (from, to) => alertFor({ ...base, print: from }, { ...base, print: to })?.title;
  assert.match(t('standby', 'printing'), /started/);
  assert.match(t('printing', 'complete'), /finished/);
  assert.match(t('printing', 'error'), /failed/);
  assert.match(t('printing', 'paused'), /paused/);
  assert.match(t('paused', 'printing'), /resumed/);
  assert.match(t('printing', 'cancelled'), /cancelled/);
  assert.equal(t('printing', 'printing'), undefined);
  const shut = alertFor(base, { ...base, klippy: 'shutdown', klippyMsg: 'Shutdown due to webhooks request' });
  assert.equal(shut.priority, 5);
  assert.match(alertFor(base, { ...base, online: false }).title, /offline/);
  assert.match(alertFor({ ...base, online: false }, base).title, /back online/);
});

test('tick sends one alert per change and only writes KV on change', async () => {
  const e = env();
  await tick(e); // remembers standby, no alert
  assert.equal(sent.length, 0);
  const w0 = kvWrites;
  await tick(e);
  assert.equal(kvWrites, w0, 'nothing changed, nothing written');
  Object.assign(printer, { print: 'printing', file: 'benchy.gcode' });
  await tick(e);
  assert.equal(sent.length, 1);
  assert.match(sent[0].headers.Title, /started/);
  assert.equal(sent[0].headers.Click, 'https://printer2.example.com');
  Object.assign(printer, { print: 'complete' });
  await tick(e);
  assert.match(sent[1].headers.Title, /finished/);
  printer.online = false;
  await tick(e);
  assert.match(sent[2].headers.Title, /offline/);
  await tick(e);
  assert.equal(sent.length, 3, 'offline is reported once');
});

test('spaghetti: two strikes pause the print and send the snapshot, once', async () => {
  const e = env();
  kv.set('watch', JSON.stringify({ enabled: true, agreed: true, strikes: 0 }));
  Object.assign(printer, { print: 'printing', file: 'long.gcode', duration: 600 });
  await tick(e, 0); // remember printing
  aiAnswer = 'Sure: {"spaghetti": true, "confidence": 0.92, "reason": "tangled strands"}';
  await tick(e, 5 * 60_000);
  assert.equal(pauses, 0, 'one strike is not enough');
  assert.equal(JSON.parse(kv.get('watch')).strikes, 1);
  await tick(e, 10 * 60_000);
  assert.equal(pauses, 1);
  const alert = sent.find((s) => /spaghetti/.test(s.headers.Title));
  assert.ok(alert && alert.method === 'PUT' && alert.headers.Filename === 'snapshot.jpg', 'snapshot attached');
  await tick(e, 11 * 60_000); // printer now reports paused
  assert.equal(sent.filter((s) => /paused/.test(s.headers.Title)).length, 1, 'no second alert for our own pause');
});

test('watch does nothing unless enabled, agreed, printing, past the first minutes, and due', async () => {
  const e = env();
  let calls = 0;
  e.AI.run = async () => { calls++; return { response: '{"spaghetti": true, "confidence": 1}' }; };
  Object.assign(printer, { print: 'printing', duration: 600 });
  kv.set('watch', JSON.stringify({ enabled: true, agreed: false }));
  await tick(e, 0);
  kv.set('watch', JSON.stringify({ enabled: false, agreed: true }));
  await tick(e, 0);
  kv.set('watch', JSON.stringify({ enabled: true, agreed: true }));
  printer.duration = 30;
  await tick(e, 0);
  assert.equal(calls, 0);
  printer.duration = 600;
  await tick(e, 0);
  await tick(e, 60_000);
  assert.equal(calls, 1, 'every 5 minutes by default');
  const low = env();
  low.DETECT_MIN_CONFIDENCE = '0.95';
  aiAnswer = '{"spaghetti": true, "confidence": 0.5}';
  assert.equal(watchSettings(low).minConfidence, 0.95);
});

test('verdict parsing needs an actual answer', () => {
  assert.deepEqual(parseVerdict('{"spaghetti": false, "confidence": 0.8, "reason": "ok"}'), { spaghetti: false, confidence: 0.8, reason: 'ok' });
  assert.equal(parseVerdict('no json here'), null);
  assert.equal(parseVerdict('{"spaghetti": "yes"}').spaghetti, true);
  assert.equal(parseVerdict('{"confidence": 0.9}'), null);
  assert.equal(parseVerdict('{"spaghetti": true, "confidence": 7}').confidence, 1);
});

test('Telegram: text alerts, photo alerts with the snapshot, and both channels together', async () => {
  const e = { ...env(), NTFY_TOPIC: '', TELEGRAM_BOT_TOKEN: 'TOKEN', TELEGRAM_CHAT_ID: '12345' };
  assert.deepEqual(watchSettings(e).channels, ['telegram']);
  assert.equal(await notify(e, { title: 'IR3: finished', message: 'cube.gcode', priority: 3 }), true);
  assert.equal(tg[0].method, 'sendMessage');
  assert.equal(tg[0].body.chat_id, '12345');
  assert.match(tg[0].body.text, /IR3: finished\ncube\.gcode\nhttps:\/\/printer2\.example\.com/);
  assert.equal(tg[0].body.disable_notification, false);
  await notify(e, { title: 'IR3: started', message: 'x', priority: 2 });
  assert.equal(tg[1].body.disable_notification, true, 'low-priority alerts are silent');
  await notify(e, { title: 'IR3: paused, looks like spaghetti', message: 'tangled', priority: 5, image: new Uint8Array([0xff, 0xd8, 1]) });
  assert.equal(tg[2].method, 'sendPhoto');
  assert.equal(tg[2].body.photo, 'blob:image/jpeg:3');
  assert.match(tg[2].body.caption, /spaghetti/);
  const both = { ...e, NTFY_TOPIC: 'secret-topic' };
  assert.deepEqual(watchSettings(both).channels, ['telegram', 'ntfy']);
  await notify(both, { title: 'IR3: test', message: 'hi' });
  assert.equal(tg.length, 4);
  assert.equal(sent.length, 1);
});

test('falls back to an older image format when Workers AI rejects the first (error 3030)', async () => {
  const e = env();
  const seen = [];
  e.AI.run = async (model, input) => {
    seen.push(input);
    if (seen.length === 1) throw new Error('3030: Unable to add image when there are no user-supplied nor system-supplied messages.');
    return { response: '{"spaghetti": false, "confidence": 0.8, "reason": "ok"}' };
  };
  const { verdict } = await checkSnapshot(e, watchSettings(e));
  assert.equal(verdict.spaghetti, false);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].messages[0].role, 'system');
  assert.equal(seen[1].image.length, 400);
  // The working format is remembered: the next check goes straight to it.
  await checkSnapshot(e, watchSettings(e));
  assert.equal(seen.length, 3);
  assert.ok(Array.isArray(seen[2].image));
});

test('a non-image snapshot (no camera) gives a clear error and never calls the model', async () => {
  const e = env();
  let calls = 0;
  e.AI.run = async () => { calls++; return { response: '{}' }; };
  snapshot = { type: 'text/html', body: '<html>no webcam</html>' };
  await assert.rejects(checkSnapshot(e, watchSettings(e)), /Camera snapshot unavailable/);
  assert.equal(calls, 0);
});

test('an outage error is not retried in other formats', async () => {
  const e = env();
  let calls = 0;
  e.AI.run = async () => { calls++; throw new Error('5007: capacity temporarily exceeded'); };
  await assert.rejects(checkSnapshot(e, watchSettings(e)), /capacity/);
  assert.equal(calls, 1);
});

test('verdicts are read from objects, fenced JSON, loose text and bare yes/no', () => {
  assert.deepEqual(parseVerdict({ spaghetti: true, confidence: 0.9, reason: 'strands' }), { spaghetti: true, confidence: 0.9, reason: 'strands' });
  assert.equal(parseVerdict('```json\n{"spaghetti": false, "confidence": 0.8}\n```').spaghetti, false);
  const loose = parseVerdict("spaghetti: true, confidence: 0.75, reason: 'blob on nozzle'");
  assert.deepEqual(loose, { spaghetti: true, confidence: 0.75, reason: 'blob on nozzle' });
  assert.equal(parseVerdict('No, the print looks normal.').spaghetti, false);
  assert.equal(parseVerdict('I cannot see a printer in this image.'), null);
});

test('the camera picked for the watch is the one the checks look at', async () => {
  assert.ok(isSnapshotPath('/webcam2/?action=snapshot'));
  for (const bad of ['/printer/print/cancel', '/webcam2/?action=stream', 'https://evil.example/x.jpg', '/webcam/../x', null]) assert.ok(!isSnapshotPath(bad), String(bad));
  const e = env();
  assert.equal(snapshotFor(watchSettings(e), {}).snapshot, '/webcam/?action=snapshot');
  assert.equal(snapshotFor(watchSettings(e), { cam: '/printer/emergency_stop' }).snapshot, '/webcam/?action=snapshot', 'bad stored value ignored');
  await checkSnapshot(e, snapshotFor(watchSettings(e), { cam: '/webcam2/?action=snapshot' }));
  assert.equal(printer.cam2, 1);
});

test('live view switch: only-while-printing follows the print; off means off', async () => {
  const { liveState } = await import('../src/watch.js');
  assert.deepEqual(liveState(null, 'printing'), { on: false, onlyPrinting: false, cams: ['1', '2'], active: false });
  assert.equal(liveState({ on: true, onlyPrinting: true, cams: ['1'] }, 'standby').active, false);
  assert.equal(liveState({ on: true, onlyPrinting: true, cams: ['1'] }, 'printing').active, true);
  assert.equal(liveState({ on: true, onlyPrinting: false, cams: ['1'] }, null).active, true);
  assert.deepEqual(liveState({ on: true, cams: ['1', '3', '9', '../x'] }).cams, ['1', '3'], 'unknown cameras dropped');
  assert.deepEqual(liveState({ on: true, cams: ['3'] }, 'printing').cams, ['3'], 'camera 3 selectable on its own');
  assert.equal(liveState({ on: true, cams: [] }).active, false, 'no cameras, not on air');
  // The cron flips it as prints start and stop.
  const e = env(); kv.set('live', JSON.stringify({ on: true, onlyPrinting: true, cams: ['2'], active: false }));
  printer.print = 'printing'; printer.duration = 30;
  await tick(e);
  assert.equal(JSON.parse(kv.get('live')).active, true);
  printer.print = 'complete';
  await tick(e);
  assert.equal(JSON.parse(kv.get('live')).active, false);
});
