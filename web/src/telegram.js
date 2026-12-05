// Telegram commands and buttons for the printer.
//
// There is no webhook and no public endpoint: the once-a-minute cron asks
// Telegram for new messages (a long poll of about 50 s), so nothing on the
// internet can push requests into this Worker. Every request is checked:
//   - only a private chat whose id is TELEGRAM_CHAT_ID is answered;
//   - buttons carry a random one-time code stored in KV for 10 minutes, never
//     a command or a file name, so a forged or replayed button does nothing;
//   - starting, cancelling and rolling the belt ask for a second tap;
//   - every action re-checks the printer's live state first (no start while
//     printing, Klipper must be ready), the same guards as the web page.

import { printer, printerStatus, watchSettings } from './watch.js';
import { limitsFrom } from './policy.js';

const POLL_SECONDS = 50;          // how long each cron run listens for messages
const CODE_TTL = 600;             // button codes expire after 10 minutes
const MAX_FILES = 8;

export const enabled = (env) =>
  Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID && env.STATE && String(env.TELEGRAM_COMMANDS || 'on').toLowerCase() !== 'off');

async function tg(env, method, body, { form } = {}) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, form
    ? { method: 'POST', body }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw Object.assign(new Error(`telegram ${method}: ${data.description || res.status}`), { code: data.error_code || res.status });
  return data.result;
}

// ---- One-time button codes ----------------------------------------------

const randomCode = () => {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(36).padStart(2, '0')).join('').slice(0, 20);
};
export async function makeButton(env, text, action) {
  const code = randomCode();
  await env.STATE.put(`tg:${code}`, JSON.stringify(action), { expirationTtl: CODE_TTL });
  return { text, callback_data: `k:${code}` };
}
async function takeButton(env, data) {
  const m = /^k:([a-z0-9]{8,24})$/.exec(String(data || ''));
  if (!m) return null;
  const key = `tg:${m[1]}`;
  const action = await env.STATE.get(key, 'json');
  if (action) await env.STATE.delete(key);
  return action;
}
const rows = (buttons, per = 2) => {
  const out = [];
  for (let i = 0; i < buttons.length; i += per) out.push(buttons.slice(i, i + per));
  return { inline_keyboard: out };
};

/** Buttons that fit the printer's state, for alerts and /status. */
export async function stateButtons(env, print) {
  const b = [];
  if (print === 'printing') b.push(await makeButton(env, '⏸ Pause', { a: 'pause' }), await makeButton(env, '✖ Cancel…', { a: 'cancel?' }));
  else if (print === 'paused') b.push(await makeButton(env, '▶ Resume', { a: 'resume' }), await makeButton(env, '✖ Cancel…', { a: 'cancel?' }));
  else {
    b.push(await makeButton(env, '🖨 Print a file…', { a: 'files' }));
    if (limitsFrom(env).macros.clear) b.push(await makeButton(env, '🧹 Roll belt…', { a: 'clear?' }));
  }
  b.push(await makeButton(env, '📷 Photo', { a: 'photo' }), await makeButton(env, '🔄 Status', { a: 'status' }));
  return rows(b);
}

// ---- Printer helpers -----------------------------------------------------

const send = (env, text, extra = {}) => tg(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, text: String(text).slice(0, 3900), disable_web_page_preview: true, ...extra });

async function snapshots(env) {
  const out = [];
  let cams = [];
  try {
    cams = ((await (await printer(env, '/server/webcams/list')).json()).result?.webcams || []).filter((w) => w.enabled !== false && w.snapshot_url);
  } catch { /* fall back below */ }
  if (!cams.length) cams = [{ name: 'Camera', snapshot_url: watchSettings(env).snapshot }];
  for (const c of cams.slice(0, 2)) {
    let path = String(c.snapshot_url);
    if (/^https?:/.test(path)) { const u = new URL(path); path = u.pathname + u.search; }
    if (!/^\/webcam\d*\/\?action=snapshot$/.test(path)) continue;     // only Moonraker webcam snapshots
    try {
      const r = await printer(env, path, { timeout: 10000 });
      if (!(r.headers.get('content-type') || '').startsWith('image/')) continue;
      out.push({ name: /^\d+$/.test(c.name) ? `Camera ${c.name}` : c.name, image: await r.arrayBuffer() });
    } catch { /* skip that camera */ }
  }
  return out;
}

async function sendPhotos(env, caption, markup) {
  const shots = await snapshots(env);
  if (!shots.length) return send(env, `${caption}\n(No camera image right now.)`, markup ? { reply_markup: markup } : {});
  for (let i = 0; i < shots.length; i++) {
    const last = i === shots.length - 1;
    const fd = new FormData();
    fd.append('chat_id', String(env.TELEGRAM_CHAT_ID));
    fd.append('caption', (last ? caption : shots[i].name).slice(0, 1000));
    if (last && markup) fd.append('reply_markup', JSON.stringify(markup));
    fd.append('photo', new Blob([shots[i].image], { type: 'image/jpeg' }), 'snapshot.jpg');
    await tg(env, 'sendPhoto', fd, { form: true });
  }
}

async function statusText(env) {
  const r = await printer(env, '/printer/objects/query?print_stats&extruder&heater_bed&display_status&webhooks');
  const s = (await r.json()).result.status;
  const ps = s.print_stats || {};
  const lines = [`${env.PRINTER_NAME || 'Printer'}: ${ps.state || 'unknown'}${s.webhooks?.state !== 'ready' ? ` (Klipper ${s.webhooks?.state})` : ''}`];
  if (ps.filename) lines.push(`File: ${ps.filename}`);
  if (ps.state === 'printing' || ps.state === 'paused') {
    const p = s.display_status?.progress || 0;
    const el = ps.print_duration || 0;
    const left = p > 0.01 ? (el / p) - el : null;
    const hm = (sec) => `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m`;
    lines.push(`Progress: ${Math.round(p * 100)}%  ·  ${hm(el)} in${left != null ? `, about ${hm(left)} left` : ''}`);
  }
  const t = (h) => `${Math.round(h?.temperature ?? 0)}°${h?.target ? ` → ${Math.round(h.target)}°` : ''}`;
  lines.push(`Nozzle ${t(s.extruder)}  ·  Bed/belt ${t(s.heater_bed)}`);
  return { text: lines.join('\n'), print: ps.state || 'standby' };
}

async function guardIdle(env) {
  const st = await printerStatus(env);
  if (st.print === 'printing' || st.print === 'paused') return `Not while a print is running (${st.file || 'current print'}).`;
  if (st.klippy !== 'ready') return `Klipper is ${st.klippy}. Check the printer first.`;
  return null;
}

const family = (s) => {
  const m = /\b(PETG|PET|PLA|TPU|TPE|ABS|ASA)\b/i.exec(String(s || '').replace(/[_.]/g, ' '));
  if (!m) return null;
  const t = m[1].toUpperCase();
  return { PET: 'PETG', TPE: 'TPU' }[t] || t;
};

// ---- Actions ---------------------------------------------------------------

async function listFiles(env) {
  const r = await printer(env, '/server/files/list?root=gcodes');
  const files = ((await r.json()).result || [])
    .filter((f) => /\.gcode$/i.test(f.path || f.filename || '') && !String(f.path || '').startsWith('.'))
    .sort((a, b) => (b.modified || 0) - (a.modified || 0))
    .slice(0, MAX_FILES);
  if (!files.length) return send(env, 'No G-code files on the printer yet. Upload one on the controller page.');
  const buttons = [];
  for (const f of files) {
    const name = f.path || f.filename;
    buttons.push(await makeButton(env, name.length > 40 ? name.slice(0, 37) + '…' : name, { a: 'pick', file: name }));
  }
  return send(env, 'Which file? (newest first)', { reply_markup: rows(buttons, 1) });
}

async function pickFile(env, file) {
  let meta = {};
  try { meta = (await (await printer(env, `/server/files/metadata?filename=${encodeURIComponent(file)}`)).json()).result || {}; } catch { /* no metadata */ }
  const sliced = family(meta.filament_type) || family(meta.filament_name) || family(file);
  const loaded = await env.STATE.get('filament');
  const temps = [meta.first_layer_extr_temp && `nozzle ${meta.first_layer_extr_temp}°`, meta.first_layer_bed_temp != null && `bed/belt ${meta.first_layer_bed_temp}°`].filter(Boolean).join(', ');
  const mismatch = sliced && loaded && sliced !== loaded;
  const lines = [`Print ${file}?`, `Sliced for: ${sliced || 'unknown filament'}${temps ? ` (${temps})` : ''}`, `Loaded: ${loaded || 'not set on the controller'}`];
  if (mismatch) lines.push(`⚠️ This file was sliced for ${sliced} but ${loaded} is loaded. It will use the file's temperatures.`);
  lines.push('Check the belt/bed is clear first.');
  const go = await makeButton(env, mismatch ? '⚠️ Start anyway' : '✅ Start print', { a: 'start', file });
  const no = await makeButton(env, 'Not now', { a: 'none' });
  return send(env, lines.join('\n'), { reply_markup: rows([go, no]) });
}

async function act(env, action) {
  const name = env.PRINTER_NAME || 'Printer';
  switch (action.a) {
    case 'status': {
      const { text, print } = await statusText(env);
      return sendPhotos(env, text, await stateButtons(env, print));
    }
    case 'photo':
      return sendPhotos(env, `${name}: ${new Date().toLocaleTimeString('en-US', { timeZone: env.TIMEZONE || 'UTC' })}`);
    case 'files':
      return listFiles(env);
    case 'pick':
      return pickFile(env, action.file);
    case 'start': {
      const why = await guardIdle(env);
      if (why) return send(env, why);
      await printer(env, `/printer/print/start?filename=${encodeURIComponent(action.file)}`, { method: 'POST' });
      return send(env, `🖨 Starting ${action.file}. I'll send photos if anything goes wrong.`, { reply_markup: await stateButtons(env, 'printing') });
    }
    case 'pause': {
      const st = await printerStatus(env);
      if (st.print !== 'printing') return send(env, `Nothing to pause: the printer is ${st.print}.`);
      await printer(env, '/printer/print/pause', { method: 'POST' });
      return send(env, `⏸ Pausing ${st.file}.`, { reply_markup: await stateButtons(env, 'paused') });
    }
    case 'resume': {
      const st = await printerStatus(env);
      if (st.print !== 'paused') return send(env, `Nothing to resume: the printer is ${st.print}.`);
      await printer(env, '/printer/print/resume', { method: 'POST' });
      return send(env, `▶ Resuming ${st.file}.`, { reply_markup: await stateButtons(env, 'printing') });
    }
    case 'cancel?': {
      const st = await printerStatus(env);
      if (st.print !== 'printing' && st.print !== 'paused') return send(env, `Nothing to cancel: the printer is ${st.print}.`);
      const yes = await makeButton(env, '✖ Yes, cancel it', { a: 'cancel', file: st.file });
      const no = await makeButton(env, 'Keep printing', { a: 'none' });
      return send(env, `Cancel ${st.file}? This can't be undone.`, { reply_markup: rows([yes, no]) });
    }
    case 'cancel': {
      const st = await printerStatus(env);
      if ((st.print !== 'printing' && st.print !== 'paused') || st.file !== action.file) return send(env, 'That print is no longer running; nothing cancelled.');
      await printer(env, '/printer/print/cancel', { method: 'POST' });
      return send(env, `✖ Cancelling ${st.file}.`);
    }
    case 'clear?': {
      if (!limitsFrom(env).macros.clear) return send(env, 'No belt-roll macro is configured.');
      const yes = await makeButton(env, '🧹 Roll the belt', { a: 'clear' });
      const no = await makeButton(env, 'Not now', { a: 'none' });
      return send(env, 'Roll the belt to drop finished parts? The printer homes, lifts the nozzle and runs the belt.', { reply_markup: rows([yes, no]) });
    }
    case 'clear': {
      const macro = limitsFrom(env).macros.clear;
      if (!macro) return send(env, 'No belt-roll macro is configured.');
      const why = await guardIdle(env);
      if (why) return send(env, why);
      await printer(env, `/printer/gcode/script?script=${encodeURIComponent(macro)}`, { method: 'POST', timeout: 8000 }).catch((e) => {
        if (!/timeout|abort/i.test(String(e))) throw e;   // the macro keeps running after a slow reply
      });
      return send(env, '🧹 Rolling the belt.');
    }
    case 'none':
      return null;
    default:
      return send(env, 'That button has expired. Send /status for fresh ones.');
  }
}

const HELP = [
  'Printer commands:',
  '/status: progress, temperatures and a photo, with buttons',
  '/print: pick a file to print',
  '/photo: camera photos',
  '/pause, /resume, /cancel',
  '/belt: roll the belt (only when nothing is printing)',
].join('\n');

const COMMANDS = { status: { a: 'status' }, photo: { a: 'photo' }, print: { a: 'files' }, files: { a: 'files' }, pause: { a: 'pause' }, resume: { a: 'resume' }, cancel: { a: 'cancel?' }, belt: { a: 'clear?' } };

/** Handle one Telegram update. Returns what it did, for logs and tests. */
export async function handleUpdate(env, u) {
  const chatId = String(env.TELEGRAM_CHAT_ID);
  const msg = u.message;
  const cb = u.callback_query;
  const chat = msg?.chat || cb?.message?.chat;
  // Only your own private chat with the bot. Group chats and strangers are ignored.
  if (!chat || String(chat.id) !== chatId || chat.type !== 'private') return 'ignored';
  if (cb) {
    await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
    // Take the buttons off the message that was tapped, so it can't be tapped twice.
    if (cb.message?.message_id) await tg(env, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    const action = await takeButton(env, cb.data);
    console.log(JSON.stringify({ telegram: 'button', action: action?.a || 'expired', file: action?.file }));
    await act(env, action || { a: 'expired' });
    return action?.a || 'expired';
  }
  const m = /^\/([a-z]+)(@\w+)?\b/i.exec(msg?.text || '');
  const cmd = m ? m[1].toLowerCase() : '';
  if (COMMANDS[cmd]) {
    console.log(JSON.stringify({ telegram: 'command', cmd }));
    await act(env, COMMANDS[cmd]);
    return cmd;
  }
  await send(env, HELP, { reply_markup: await stateButtons(env, (await printerStatus(env).catch(() => ({ print: 'standby' }))).print) });
  return 'help';
}

/** Listen for messages until `until` (ms). Called from the cron. */
export async function poll(env, until = Date.now() + POLL_SECONDS * 1000) {
  if (!enabled(env)) return { skipped: true };
  let offset = Number(await env.STATE.get('tg:offset')) || 0;
  let handled = 0;
  if (!(await env.STATE.get('tg:menu'))) {
    // Show the commands in Telegram's menu (once).
    await tg(env, 'setMyCommands', { commands: [
      { command: 'status', description: 'Progress, temperatures and a photo' },
      { command: 'print', description: 'Pick a file to print' },
      { command: 'photo', description: 'Camera photos' },
      { command: 'pause', description: 'Pause the print' },
      { command: 'resume', description: 'Resume the print' },
      { command: 'cancel', description: 'Cancel the print (asks first)' },
      { command: 'belt', description: 'Roll the belt (asks first)' },
    ] }).then(() => env.STATE.put('tg:menu', '1')).catch(() => {});
  }
  while (Date.now() < until - 3000) {
    const wait = Math.max(1, Math.min(25, Math.floor((until - Date.now()) / 1000) - 3));
    const asked = Date.now();
    let updates;
    try {
      updates = await tg(env, 'getUpdates', { offset, timeout: wait, allowed_updates: ['message', 'callback_query'] });
    } catch (e) {
      // 409: another run is still listening, or a webhook is set. Try again next minute.
      console.log(JSON.stringify({ telegram: 'poll failed', error: String(e.message || e).slice(0, 160) }));
      break;
    }
    if (!updates.length && Date.now() - asked < 1000) await new Promise((r) => setTimeout(r, 1000));   // never spin
    for (const u of updates) {
      offset = Math.max(offset, u.update_id + 1);
      await env.STATE.put('tg:offset', String(offset));   // saved first: a failing update is never retried in a loop
      try { await handleUpdate(env, u); handled++; } catch (e) {
        console.log(JSON.stringify({ telegram: 'update failed', error: String(e.message || e).slice(0, 160) }));
        await send(env, `Couldn't do that: ${String(e.message || e).slice(0, 200)}`).catch(() => {});
      }
    }
  }
  return { handled, offset };
}
