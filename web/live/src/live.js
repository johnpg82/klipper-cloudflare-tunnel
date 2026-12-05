// Klipper Remote: public live view.
//
// A separate Worker that shows the printer's cameras to anyone, and can do
// nothing else. On purpose it has:
//   - no Moonraker calls: the only upstream requests are the fixed snapshot
//     paths in CAMERAS, built here, never from the visitor's URL;
//   - its own Access service token, which Cloudflare Access should allow on
//     the camera snapshot paths only (see README), so even a bug here can't
//     reach the printer's API;
//   - an on/off switch the signed-in controller writes to KV ("live"); when
//     it's off or missing, visitors get an "off air" picture and the printer
//     is never contacted.
// Frames are cached at the edge, so the printer sees at most FPS requests per
// second per camera per Cloudflare location, however many people watch.

export const CAMERAS = {
  1: { origin: 'PRINTER_URL', path: '/webcam/?action=snapshot' },
  2: { origin: 'PRINTER_URL', path: '/webcam2/?action=snapshot' },
  3: { origin: 'BAMBU_URL', path: '/api/frame.jpeg?src=bambu' },
};
const MAX_FRAME = 4 * 1024 * 1024;
const STREAM_SECONDS = 600;          // a viewer's stream ends after 10 minutes; the embed reconnects
const FLAG_TTL = 15_000;             // re-read the on/off switch at most every 15 s per isolate

let flag = { at: 0, value: null };
const frames = new Map();            // camera -> { at, bytes } (per isolate)

const fps = (env) => Math.max(0.5, Math.min(5, Number(env.LIVE_FPS) || 2));

/** Service-token values as stored, tolerating a pasted "CF-Access-Client-Id: …" header line, quotes or spaces. */
export function tokenFrom(env) {
  const clean = (v) => String(v || '').trim().replace(/^CF-Access-Client-(Id|Secret)\s*:\s*/i, '').replace(/^["']|["']$/g, '').replace(/[^\x21-\x7e]/g, '');
  let id = clean(env.LIVE_CLIENT_ID), secret = clean(env.LIVE_CLIENT_SECRET);
  if (!id.endsWith('.access') && secret.endsWith('.access')) [id, secret] = [secret, id];   // pasted the wrong way round
  return { id, secret };
}

/** Which cameras are on air now. The controller writes {active, cams}; anything else means off. */
export async function onAir(env, now = Date.now()) {
  if (now - flag.at < FLAG_TTL && flag.value) return flag.value;
  let v = { active: false, cams: [] };
  try {
    const raw = env.STATE ? await env.STATE.get('live', 'json') : null;
    if (raw && raw.active === true) v = { active: true, cams: (Array.isArray(raw.cams) ? raw.cams : []).map(String).filter((c) => c in CAMERAS) };
  } catch { /* off */ }
  flag = { at: now, value: v };
  return v;
}
export const resetLive = () => { flag = { at: 0, value: null }; frames.clear(); };

/** One JPEG for a camera: from this isolate, else the edge cache, else the upstream camera. */
export async function frame(env, cam, now = Date.now()) {
  const maxAge = 1000 / fps(env);
  const mem = frames.get(cam);
  if (mem && now - mem.at < maxAge) return mem.bytes;
  const key = new Request(`https://live.cache/${cam}`);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const hit = cache && await cache.match(key);
  if (hit) {
    const bytes = new Uint8Array(await hit.arrayBuffer());
    frames.set(cam, { at: now, bytes });
    return bytes;
  }
  const camConfig = CAMERAS[cam];
  const originEnvVar = camConfig.origin;
  const base = (env[originEnvVar] || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^/?#]+$/.test(base)) throw new Error(`${originEnvVar} is not set or invalid`);
  const tok = tokenFrom(env);
  const res = await fetch(base + camConfig.path, {
    headers: { 'CF-Access-Client-Id': tok.id, 'CF-Access-Client-Secret': tok.secret },
    redirect: 'manual',              // an Access login redirect means "not allowed", not something to follow
    signal: AbortSignal.timeout(8000),
  });
  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (res.status !== 200 || !type.startsWith('image/jpeg')) {
    // Logged (never the token): a 302/401/403 here means Access refused the live token.
    console.log(JSON.stringify({ camera: cam, status: res.status, type, location: (res.headers.get('location') || '').split('?')[0] }));
    throw new Error(`camera ${cam} unavailable (${res.status})`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength < 100 || bytes.byteLength > MAX_FRAME) throw new Error(`camera ${cam} sent an odd frame`);
  frames.set(cam, { at: now, bytes });
  if (cache) await cache.put(key, new Response(bytes, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=1' } }));
  return bytes;
}

const SAFE = {
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'cross-origin',   // so habitnetworks.com can embed it
  'referrer-policy': 'no-referrer',
};

function card(text) {
  const t = String(text).replace(/[<>&"]/g, '');
  return new Response(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><rect width="640" height="360" fill="#0d1220"/>` +
    `<text x="320" y="190" fill="#aab6d8" font-family="sans-serif" font-size="26" text-anchor="middle">${t}</text></svg>`,
    { headers: { ...SAFE, 'content-type': 'image/svg+xml', 'cache-control': 'no-store' } });
}

function stream(env, cam, ctx) {
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter();
  const enc = new TextEncoder();
  const step = 1000 / fps(env);
  const run = (async () => {
    const end = Date.now() + STREAM_SECONDS * 1000;
    try {
      while (Date.now() < end) {
        const on = await onAir(env);
        if (!on.active || !on.cams.includes(cam)) break;
        const jpg = await frame(env, cam);
        await w.write(enc.encode(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.byteLength}\r\n\r\n`));
        await w.write(jpg);
        await w.write(enc.encode('\r\n'));
        await new Promise((r) => setTimeout(r, step));
      }
    } catch { /* viewer left, or the camera dropped */ }
    try { await w.close(); } catch { /* already closed */ }
  })();
  ctx?.waitUntil?.(run);
  return new Response(readable, {
    headers: { ...SAFE, 'content-type': 'multipart/x-mixed-replace; boundary=frame', 'cache-control': 'no-store' },
  });
}

export default {
  async fetch(req, env, ctx) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405, headers: { ...SAFE, allow: 'GET, HEAD' } });
    const { pathname } = new URL(req.url);
    // The only addresses this Worker answers. Query strings are ignored.
    const m = /^\/(1|2|3)(\.jpg)?$/.exec(pathname);
    if (!m) return new Response('Not found', { status: 404, headers: SAFE });
    const cam = m[1];
    const on = await onAir(env);
    if (!on.active || !on.cams.includes(cam)) return card('Camera is off air');
    if (!m[2]) return stream(env, cam, ctx);
    try {
      const jpg = await frame(env, cam);
      return new Response(req.method === 'HEAD' ? null : jpg, { headers: { ...SAFE, 'content-type': 'image/jpeg', 'cache-control': 'no-store' } });
    } catch {
      return card('Camera unavailable');
    }
  },
};
