// Watching the printer from Cloudflare: alerts on state changes, and an
// optional AI camera check that pauses a print that looks like spaghetti.
//
// Runs from the Worker's cron trigger (every minute). State lives in a KV
// namespace bound as STATE, written only when something changes. Alerts go
// to an ntfy topic (NTFY_TOPIC); nothing is installed on the printer.

export const MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
const PROMPT =
  'You are checking a webcam image of a 3D printer during a print. ' +
  'Answer whether the print has FAILED with "spaghetti": loose, tangled strands of extruded filament, ' +
  'a blob of plastic stuck to the nozzle, or a part that has come loose and is being dragged. ' +
  'Normal printing, a clean nozzle, and neat layered parts are NOT failures. ' +
  'Reply with only JSON: {"spaghetti": true|false, "confidence": 0.0-1.0, "reason": "a few words"}';

export function watchSettings(env = {}) {
  const n = (v, d, lo, hi) => {
    const x = Number(v);
    return Number.isFinite(x) && x >= lo && x <= hi ? x : d;
  };
  return {
    alerts: Boolean(env.NTFY_TOPIC || (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID)),
    channels: [env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID ? 'telegram' : '', env.NTFY_TOPIC ? 'ntfy' : ''].filter(Boolean),
    every: n(env.DETECT_EVERY_MIN, 5, 1, 60),
    strikes: n(env.DETECT_STRIKES, 2, 1, 5),
    minConfidence: n(env.DETECT_MIN_CONFIDENCE, 0.7, 0.3, 1),
    snapshot: /^\/[\w\-./?=&%]*$/.test(env.SNAPSHOT_PATH || '') ? env.SNAPSHOT_PATH : '/webcam/?action=snapshot',
    available: Boolean(env.AI && env.STATE),
  };
}

function printerHeaders(env) {
  const h = new Headers();
  if (env.ACCESS_CLIENT_ID && env.ACCESS_CLIENT_SECRET) {
    h.set('CF-Access-Client-Id', env.ACCESS_CLIENT_ID);
    h.set('CF-Access-Client-Secret', env.ACCESS_CLIENT_SECRET);
  }
  if (env.MOONRAKER_API_KEY) h.set('X-Api-Key', env.MOONRAKER_API_KEY);
  return h;
}

export async function printer(env, path, init = {}) {
  const res = await fetch(env.PRINTER_URL.replace(/\/+$/, '') + path, {
    ...init,
    headers: printerHeaders(env),
    redirect: 'manual',
    signal: AbortSignal.timeout(init.timeout || 15000),
  });
  if (!res.ok) throw new Error(`printer ${res.status}`);
  return res;
}

export async function printerStatus(env) {
  const r = await printer(env, '/printer/objects/query?webhooks&print_stats&extruder');
  const s = (await r.json()).result.status;
  return {
    klippy: s.webhooks?.state || 'unknown',
    klippyMsg: (s.webhooks?.state_message || '').split('\n')[0],
    print: s.print_stats?.state || 'standby',
    file: s.print_stats?.filename || '',
    msg: s.print_stats?.message || '',
    duration: s.print_stats?.print_duration || 0,
    nozzle: s.extruder?.temperature ?? 0,
  };
}

/** ASCII-only header values (ntfy headers must be ASCII). */
const ascii = (s) => String(s || '').replace(/[^\x20-\x7e]/g, '?').slice(0, 200);

/** Send an alert to every configured channel; true if at least one accepted it. */
export async function notify(env, alert) {
  const sends = [];
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) sends.push(notifyTelegram(env, alert));
  if (env.NTFY_TOPIC) sends.push(notifyNtfy(env, alert));
  if (!sends.length) return false;
  return (await Promise.all(sends)).some(Boolean);
}

const EMOJI = { 5: '🚨', 4: '⚠️', 3: '🖨️', 2: '▶️', 1: '•' };

/** Telegram Bot API: sendMessage, or sendPhoto with the snapshot. */
export async function notifyTelegram(env, { title, message, priority = 3, image, print }) {
  const api = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}`;
  const link = env.CONTROLLER_URL ? `\n${env.CONTROLLER_URL}` : '';
  const text = `${EMOJI[priority] || ''} ${title}\n${message || ''}${link}`.trim().slice(0, 1000);
  const quiet = priority <= 2;
  let markup = null;
  if (print) {
    // Buttons that fit the printer's state (Pause/Cancel, Resume/Cancel, Status...), when commands are on.
    try { const t = await import('./telegram.js'); if (t.enabled(env)) markup = await t.stateButtons(env, print); } catch { markup = null; }
  }
  try {
    let r;
    if (image) {
      const fd = new FormData();
      fd.append('chat_id', String(env.TELEGRAM_CHAT_ID));
      fd.append('caption', text);
      fd.append('disable_notification', String(quiet));
      if (markup) fd.append('reply_markup', JSON.stringify(markup));
      fd.append('photo', new Blob([image], { type: 'image/jpeg' }), 'snapshot.jpg');
      r = await fetch(`${api}/sendPhoto`, { method: 'POST', body: fd });
    } else {
      r = await fetch(`${api}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true, disable_notification: quiet, ...(markup ? { reply_markup: markup } : {}) }),
      });
    }
    return r.ok;
  } catch {
    return false;
  }
}

async function notifyNtfy(env, { title, message, priority = 3, tags = '', image }) {
  const url = `${(env.NTFY_URL || 'https://ntfy.sh').replace(/\/+$/, '')}/${encodeURIComponent(env.NTFY_TOPIC)}`;
  const headers = { Title: ascii(title), Priority: String(priority), Tags: ascii(tags) };
  if (env.CONTROLLER_URL) headers.Click = ascii(env.CONTROLLER_URL);
  const init = image
    ? { method: 'PUT', headers: { ...headers, Filename: 'snapshot.jpg', Message: ascii(message) }, body: image }
    : { method: 'POST', headers, body: message };
  try {
    const r = await fetch(url, init);
    return r.ok;
  } catch {
    return false;
  }
}

/** The alert to send for a change from `prev` to `cur`, or null. */
export function alertFor(prev, cur, name = 'Printer') {
  if (!prev) return null; // first run: just remember the state
  if (prev.online && !cur.online) return { title: `${name} is offline`, message: "Klipper Remote can't reach the printer through the tunnel.", priority: 4, tags: 'warning' };
  if (!prev.online && cur.online && prev.online !== undefined) return { title: `${name} is back online`, message: `Printer is ${cur.print}.`, priority: 2, tags: 'white_check_mark' };
  if (!cur.online) return null;
  if (prev.klippy === 'ready' && cur.klippy !== 'ready') {
    return { title: `${name}: Klipper ${cur.klippy}`, message: cur.klippyMsg || 'Klipper stopped. Check the printer.', priority: 5, tags: 'rotating_light' };
  }
  if (prev.print === cur.print) return null;
  const f = cur.file || prev.file || 'the print';
  switch (cur.print) {
    case 'printing':
      return prev.print === 'paused'
        ? { title: `${name}: resumed`, message: f, priority: 2, tags: 'arrow_forward' }
        : { title: `${name}: started`, message: f, priority: 2, tags: 'printer' };
    case 'complete':
      return { title: `${name}: finished`, message: f, priority: 3, tags: 'tada' };
    case 'cancelled':
      return { title: `${name}: cancelled`, message: f, priority: 3, tags: 'x' };
    case 'paused':
      return { title: `${name}: paused`, message: f, priority: 4, tags: 'pause_button' };
    case 'error':
      return { title: `${name}: print failed`, message: `${f}: ${cur.msg || 'error'}`, priority: 5, tags: 'rotating_light' };
    default:
      return null;
  }
}

export function parseVerdict(answer) {
  // Workers AI sometimes returns a JSON reply already parsed into an object.
  let j = answer && typeof answer === 'object' ? answer : null;
  const text = j ? '' : String(answer || '');
  if (!j) {
    const m = /\{[\s\S]*?\}/.exec(text);
    if (m) { try { j = JSON.parse(m[0]); } catch { j = null; } }
  }
  if (!j || typeof j.spaghetti !== 'boolean') {
    // Loose fallbacks: "spaghetti": false written without strict JSON, or a bare yes/no.
    const k = /spaghetti["'\s]*[:=]\s*["']?(true|false|yes|no)/i.exec(text) || /^\W*(yes|no)\s*[,.!:;-]/i.exec(text);
    if (!k) return null;
    const c = /confidence["'\s]*[:=]\s*([0-9.]+)/i.exec(text);
    const r = /reason["'\s]*[:=]\s*["']([^"']*)/i.exec(text);
    j = { spaghetti: /^(true|yes)$/i.test(k[1]), confidence: c ? c[1] : 0.5, reason: r ? r[1] : '' };
  }
  const c = Number(j.confidence);
  return { spaghetti: j.spaghetti, confidence: Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : 0.5, reason: String(j.reason || '').slice(0, 120) };
}

/** A short, printable version of the model's reply, for when it can't be read. */
export const rawReply = (answer) => (typeof answer === 'object' ? JSON.stringify(answer) : String(answer ?? '')).replace(/\s+/g, ' ').trim().slice(0, 200);

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// Workers AI has accepted images for this model in a few shapes over time,
// and has rejected some of them with errors like 3030 ("Unable to add image
// when there are no user-supplied nor system-supplied messages"). Try the
// current shape first (image inside the user message), then the older ones,
// and remember whichever one worked for the life of the isolate.
export const IMAGE_FORMATS = [
  (dataUrl) => ({
    messages: [{ role: 'user', content: [{ type: 'text', text: PROMPT }, { type: 'image_url', image_url: { url: dataUrl } }] }],
  }),
  (dataUrl, bytes) => ({
    messages: [
      { role: 'system', content: PROMPT },
      { role: 'user', content: 'Check this snapshot.' },
    ],
    image: Array.from(bytes),
  }),
  (dataUrl, bytes) => ({ prompt: PROMPT, image: Array.from(bytes) }),
];
let workingFormat = 0;
export const resetImageFormat = () => { workingFormat = 0; };

/** Ask the vision model about one snapshot. Returns {verdict, image}. */
export async function checkSnapshot(env, settings) {
  const res = await printer(env, settings.snapshot, { timeout: 10000 });
  const type = (res.headers.get('content-type') || '').toLowerCase();
  const image = await res.arrayBuffer();
  if (!type.startsWith('image/') || image.byteLength < 100) {
    throw new Error(`Camera snapshot unavailable (got ${type || 'no content type'}, ${image.byteLength} bytes). Check SNAPSHOT_PATH and that a webcam is configured.`);
  }
  const bytes = new Uint8Array(image);
  const dataUrl = `data:${type.split(';')[0]};base64,${toBase64(image)}`;
  let lastErr;
  for (let n = 0; n < IMAGE_FORMATS.length; n++) {
    const i = (workingFormat + n) % IMAGE_FORMATS.length;
    try {
      const out = await env.AI.run(MODEL, { ...IMAGE_FORMATS[i](dataUrl, bytes), max_tokens: 80, temperature: 0 });
      workingFormat = i;
      const answer = out?.response ?? out;
      return { verdict: parseVerdict(answer), raw: rawReply(answer), image };
    } catch (e) {
      lastErr = e;
      // Only a rejected input shape is worth retrying in another shape.
      if (!/3030|image|message|input|schema|prompt/i.test(String(e?.message || e))) break;
    }
  }
  throw lastErr;
}

export const getWatch = async (env) => (await env.STATE.get('watch', 'json')) || { enabled: false, agreed: false, strikes: 0 };
const putIfChanged = async (env, key, before, after) => {
  if (JSON.stringify(before) !== JSON.stringify(after)) await env.STATE.put(key, JSON.stringify(after));
};

/** One cron tick: alerts, then (while printing) the camera check. */
/** Public live view switch, read by the separate live Worker. Cameras are "1" (/webcam), "2" (/webcam2) and "3" (the Bambu X2D, on its own host). */
export const LIVE_CAMS = ['1', '2', '3'];
const DEFAULT_LIVE_CAMS = ['1', '2'];
export function liveState(saved, print) {
  const on = !!saved?.on, onlyPrinting = !!saved?.onlyPrinting;
  const cams = (Array.isArray(saved?.cams) ? saved.cams : DEFAULT_LIVE_CAMS).map(String).filter((c) => LIVE_CAMS.includes(c));
  const active = on && cams.length > 0 && (!onlyPrinting || print === 'printing' || print === 'paused');
  return { on, onlyPrinting, cams, active };
}

/** A Moonraker webcam snapshot path, as /webcam/?action=snapshot or /webcam2/?action=snapshot. */
export const isSnapshotPath = (p) => typeof p === 'string' && /^\/webcam\d*\/\?action=snapshot$/.test(p);
/** The snapshot to check: the camera picked on the page, else SNAPSHOT_PATH. */
export const snapshotFor = (settings, w) => ({ ...settings, snapshot: isSnapshotPath(w?.cam) ? w.cam : settings.snapshot });

export async function tick(env, now = Date.now()) {
  if (!env.STATE) return { skipped: 'no STATE binding' };
  const settings = watchSettings(env);
  const name = env.PRINTER_NAME || 'Printer';
  const prev = await env.STATE.get('last', 'json');
  let cur;
  try {
    cur = { online: true, ...(await printerStatus(env)) };
  } catch {
    cur = { ...(prev || {}), online: false };
  }
  const alert = alertFor(prev, cur, name);
  // Don't double-alert the pause the watcher itself caused.
  const w0 = await getWatch(env);
  const selfPaused = alert && cur.print === 'paused' && w0.pausedAt && now - w0.pausedAt < 5 * 60_000;
  if (alert && settings.alerts && !selfPaused) await notify(env, { ...alert, print: cur.online ? cur.print : null });
  const keep = { online: cur.online, klippy: cur.klippy, klippyMsg: cur.klippyMsg, print: cur.print, file: cur.file, msg: cur.msg };
  await putIfChanged(env, 'last', prev, keep);

  // Public live view: follow the print when it's set to "only while printing".
  const live0 = await env.STATE.get('live', 'json');
  if (live0?.on) await putIfChanged(env, 'live', live0, liveState(live0, cur.online ? cur.print : null));

  // Camera check
  const w = { ...w0 };
  if (cur.print !== 'printing') w.strikes = 0;
  const due = w.lastCheck == null || now - w.lastCheck >= settings.every * 60_000 - 5_000;
  if (settings.available && w.enabled && w.agreed && cur.online && cur.print === 'printing' && cur.duration >= 120 && due) {
    try {
      const { verdict, image } = await checkSnapshot(env, snapshotFor(settings, w));
      w.lastCheck = now;
      w.lastVerdict = verdict;
      if (verdict?.spaghetti && verdict.confidence >= settings.minConfidence) {
        w.strikes = (w.strikes || 0) + 1;
        if (w.strikes >= settings.strikes) {
          await printer(env, '/printer/print/pause', { method: 'POST' });
          w.strikes = 0;
          w.pausedAt = now;
          await notify(env, {
            title: `${name}: paused, looks like spaghetti`,
            message: `${cur.file}: ${verdict.reason || 'failed print detected'}. Check the camera, then resume or cancel.`,
            priority: 5,
            tags: 'spaghetti,pause_button',
            image,
            print: 'paused',
          });
        }
      } else {
        w.strikes = 0;
      }
    } catch (e) {
      w.lastCheck = now;
      w.lastVerdict = { error: String(e.message || e).slice(0, 120) };
    }
  }
  await putIfChanged(env, 'watch', w0, w);
  return { alert: alert?.title || null, watch: w };
}
