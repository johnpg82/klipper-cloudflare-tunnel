// Klipper Remote: a Cloudflare Worker that serves the printer control UI and
// relays a small set of Moonraker calls to the printer through its tunnel.
//
// It fails closed: with no Access settings, or without a valid Cloudflare
// Access login on the request, nothing reaches the printer.
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { CHUNK_MAX, camUpstream, checkApi, isChunk, limitsFrom } from './policy.js';
import { poll as pollTelegram } from './telegram.js';
import { MODEL, checkSnapshot, getWatch, isSnapshotPath, liveState, notify, printerStatus, snapshotFor, tick, watchSettings } from './watch.js';

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src https://fonts.gstatic.com; img-src 'self' blob: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const jwksByTeam = new Map();
const jwks = (team) => {
  if (!jwksByTeam.has(team)) jwksByTeam.set(team, createRemoteJWKSet(new URL(`${team}/cdn-cgi/access/certs`)));
  return jwksByTeam.get(team);
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

const secure = (res) => {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
};

function upstreamHeaders(env, req) {
  const h = new Headers();
  const type = req.headers.get('content-type');
  if (type) h.set('content-type', type);
  if (env.ACCESS_CLIENT_ID && env.ACCESS_CLIENT_SECRET) {
    h.set('CF-Access-Client-Id', env.ACCESS_CLIENT_ID);
    h.set('CF-Access-Client-Secret', env.ACCESS_CLIENT_SECRET);
  }
  if (env.MOONRAKER_API_KEY) h.set('X-Api-Key', env.MOONRAKER_API_KEY);
  return h;
}

async function relay(env, req, upstreamPath, search) {
  const target = env.PRINTER_URL.replace(/\/+$/, '') + upstreamPath + search;
  let body = req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body;
  if (isChunk(req.method, upstreamPath)) {
    // Buffer upload chunks so the printer gets an exact Content-Length.
    if (Number(req.headers.get('content-length') || 0) > CHUNK_MAX) return json({ error: { message: 'Chunk too large' } }, 413);
    body = await req.arrayBuffer();
    if (body.byteLength > CHUNK_MAX) return json({ error: { message: 'Chunk too large' } }, 413);
  }
  let res;
  try {
    res = await fetch(target, {
      method: req.method,
      headers: upstreamHeaders(env, req),
      body,
      redirect: 'manual',
    });
  } catch (e) {
    return json({ error: { message: `Can't reach the printer: ${e.message}` } }, 502);
  }
  // Long macros (heating, belt moves) can outlast Cloudflare's 100 s origin
  // timeout; Klipper keeps running them, so report that instead of an error.
  if (res.status === 524 && upstreamPath === '/printer/gcode/script') return json({ result: 'running' }, 202);
  if (res.status >= 300 && res.status < 400) {
    return json({ error: { message: "The printer's Cloudflare Access rejected this controller. Check ACCESS_CLIENT_ID/SECRET and the printer app's Service Auth policy." } }, 502);
  }
  const headers = new Headers({ 'cache-control': 'no-store' });
  const type = res.headers.get('content-type');
  if (type) headers.set('content-type', type);
  return new Response(res.body, { status: res.status, headers });
}

function setupPage(missing) {
  const items = missing.map((m) => `<li><code>${m}</code></li>`).join('');
  return secure(new Response(
    `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Klipper Remote setup</title>
<body style="font:16px/1.5 system-ui;max-width:640px;margin:40px auto;padding:0 16px">
<h1>Almost there</h1><p>This controller stays locked until these settings are filled in
(Workers &amp; Pages → this Worker → Settings → Variables and Secrets):</p><ul>${items}</ul>
<p>See the <b>Web controller</b> section of the klipper-tunnel README.</p></body>`,
    { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } },
  ));
}

async function watchApi(req, env, pathname, who) {
  const ws = watchSettings(env);
  if (!ws.available) return json({ error: { message: 'Watching needs the STATE (KV) and AI bindings; see the README.' } }, 501);
  const w = await getWatch(env);
  const save = async (next) => { await env.STATE.put('watch', JSON.stringify(next)); return next; };
  const view = (x) => ({ enabled: !!x.enabled, agreed: !!x.agreed, every: ws.every, strikes: x.strikes || 0,
    lastCheck: x.lastCheck || null, lastVerdict: x.lastVerdict || null, alerts: ws.alerts, model: MODEL,
    cam: snapshotFor(ws, x).snapshot });
  if (req.method === 'GET' && pathname === '/api/watch') return json({ result: view(w) });
  if (req.method === 'POST' && pathname === '/api/watch/agree') {
    // The signed-in owner ticked the box agreeing to Meta's Llama 3.2 license.
    try { await env.AI.run(MODEL, { prompt: 'agree' }); } catch { /* already agreed returns an error on some accounts */ }
    console.log(JSON.stringify({ who: who.email, action: 'agreed to model license', model: MODEL }));
    return json({ result: view(await save({ ...w, agreed: true })) });
  }
  if (req.method === 'POST' && pathname === '/api/watch/enable') {
    const on = new URL(req.url).searchParams.get('on') === '1';
    if (on && !w.agreed) return json({ error: { message: 'Agree to the model license first' } }, 409);
    return json({ result: view(await save({ ...w, enabled: on, strikes: 0 })) });
  }
  if (req.method === 'POST' && pathname === '/api/watch/camera') {
    // Which camera the AI check looks at: a webcam snapshot path, nothing else.
    const path = new URL(req.url).searchParams.get('snapshot') || '';
    if (!isSnapshotPath(path)) return json({ error: { message: 'Not a webcam snapshot path' } }, 400);
    console.log(JSON.stringify({ who: who.email, action: 'watch camera', path }));
    return json({ result: view(await save({ ...w, cam: path, strikes: 0 })) });
  }
  if (req.method === 'POST' && pathname === '/api/watch/check') {
    if (!w.agreed) return json({ error: { message: 'Agree to the model license first' } }, 409);
    try {
      const { verdict, raw } = await checkSnapshot(env, snapshotFor(ws, w));
      return json({ result: { verdict, raw: verdict ? undefined : raw } });
    } catch (e) {
      return json({ error: { message: `Check failed: ${e.message}` } }, 502);
    }
  }
  if (req.method === 'POST' && pathname === '/api/watch/test') {
    if (!ws.alerts) return json({ error: { message: 'Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID (or NTFY_TOPIC) to turn on alerts' } }, 501);
    const ok = await notify(env, { title: `${env.PRINTER_NAME || 'Printer'}: test alert`, message: 'Alerts from Klipper Remote are working.', priority: 3, tags: 'bell' });
    return ok ? json({ result: 'sent' }) : json({ error: { message: `${ws.channels.join(' and ')} did not accept the alert` } }, 502);
  }
  return json({ error: { message: 'Not found' } }, 404);
}

export default {
  async scheduled(event, env, ctx) {
    const missing = ['PRINTER_URL'].filter((k) => !(env[k] || '').trim());
    if (missing.length) return;
    const started = Date.now();
    ctx.waitUntil(Promise.allSettled([
      tick(env).catch((e) => console.log(JSON.stringify({ tick: 'failed', error: String(e) }))),
      // Telegram commands: listen until just before the next minute's run.
      pollTelegram(env, started + 50_000).catch((e) => console.log(JSON.stringify({ telegram: 'failed', error: String(e) }))),
    ]));
  },

  async fetch(req, env) {
    const url = new URL(req.url);
    const team = (env.TEAM_DOMAIN || '').trim().replace(/\/+$/, '');
    const missing = ['TEAM_DOMAIN', 'POLICY_AUD', 'PRINTER_URL'].filter((k) => !(env[k] || '').trim());
    if (missing.length) return setupPage(missing);

    // 1. Only people Cloudflare Access let in get anything at all.
    const token = req.headers.get('cf-access-jwt-assertion');
    if (!token) return new Response('Sign in through Cloudflare Access to use this controller.', { status: 403 });
    let who;
    try {
      ({ payload: who } = await jwtVerify(token, jwks(team), { issuer: team, audience: env.POLICY_AUD.trim() }));
    } catch {
      return new Response('Your Cloudflare Access login is not valid for this controller.', { status: 403 });
    }

    const limits = limitsFrom(env);
    if (url.pathname === '/api/me') {
      const ws = watchSettings(env);
      return json({ email: who.email || null, printer: env.PRINTER_NAME || 'My printer', kind: env.PRINTER_KIND || 'bed', limits,
        watch: { alerts: ws.alerts, channels: ws.channels, detect: ws.available, every: ws.every },
        live: { available: Boolean(env.STATE), url: /^https:\/\/[^/?#]+$/.test((env.LIVE_URL || '').trim()) ? env.LIVE_URL.trim() : null } });
    }
    if (url.pathname === '/api/filament') {
      // Which filament is on the printer, so every device shows the same answer.
      if (req.method === 'GET') return json({ result: { type: env.STATE ? await env.STATE.get('filament') : null } });
      if (req.method !== 'POST' || req.headers.get('x-klipper-remote') !== '1') return json({ error: { message: 'Missing request header' } }, 403);
      const type = url.searchParams.get('type') || '';
      if (!/^[A-Za-z][A-Za-z0-9+ -]{0,15}$/.test(type)) return json({ error: { message: 'Bad filament type' } }, 400);
      if (!env.STATE) return json({ result: { type, saved: false } });
      if ((await env.STATE.get('filament')) !== type) await env.STATE.put('filament', type);
      console.log(JSON.stringify({ who: who.email, action: 'filament loaded', type }));
      return json({ result: { type, saved: true } });
    }
    if (url.pathname === '/api/live') {
      // The public live view's on/off switch. Only signed-in users reach this.
      if (!env.STATE) return json({ error: { message: 'The live view needs the STATE (KV) binding' } }, 501);
      const saved = await env.STATE.get('live', 'json');
      if (req.method === 'GET') return json({ result: { ...liveState(saved), active: !!saved?.active } });
      if (req.method !== 'POST' || req.headers.get('x-klipper-remote') !== '1') return json({ error: { message: 'Missing request header' } }, 403);
      const q = url.searchParams;
      const want = { on: q.get('on') === '1', onlyPrinting: q.get('only') === '1', cams: (q.get('cams') || '').split(',').filter(Boolean) };
      let print = null;
      if (want.on && want.onlyPrinting) { try { print = (await printerStatus(env)).print; } catch { print = null; } }
      const next = liveState(want, want.onlyPrinting ? print : 'standby');
      await env.STATE.put('live', JSON.stringify(next));
      console.log(JSON.stringify({ who: who.email, action: 'live view', ...next }));
      return json({ result: next });
    }
    if (url.pathname.startsWith('/api/watch')) {
      if (req.method !== 'GET' && req.headers.get('x-klipper-remote') !== '1') return json({ error: { message: 'Missing request header' } }, 403);
      return watchApi(req, env, url.pathname, who);
    }

    if (url.pathname.startsWith('/api/')) {
      // 2. Writes must come from this page (blocks cross-site form posts).
      if (req.method !== 'GET' && req.headers.get('x-klipper-remote') !== '1') return json({ error: { message: 'Missing request header' } }, 403);
      // 3. Only the calls the UI needs, with heater limits enforced here.
      const path = url.pathname.slice(4);
      const verdict = checkApi(req.method, path, url.searchParams, limits);
      if (!verdict.ok) return json({ error: { message: verdict.reason } }, verdict.status);
      if (verdict.guard) {
        // Checked against the printer's live state, not the page's.
        let st;
        try { st = await printerStatus(env); } catch (e) { return json({ error: { message: `Can't check the printer first: ${e.message}` } }, 502); }
        if (st.print === 'printing' || st.print === 'paused') return json({ error: { message: 'Not while a print is running' } }, 409);
        if (st.klippy !== 'ready') return json({ error: { message: `Klipper is ${st.klippy}` } }, 409);
        if (verdict.guard === 'hot' && st.nozzle < limits.loadMinTemp) {
          return json({ error: { message: `Heat the nozzle to at least ${limits.loadMinTemp}° first (it's ${Math.round(st.nozzle)}°)` } }, 409);
        }
      }
      if (req.method !== 'GET' && req.method !== 'PUT') console.log(JSON.stringify({ who: who.email, method: req.method, path, query: url.search }));
      return relay(env, req, path, url.search);
    }

    if (url.pathname.startsWith('/cam/')) {
      const path = camUpstream(url.pathname);
      if (req.method !== 'GET' || !path) return new Response('Not found', { status: 404 });
      return relay(env, req, path, url.search);
    }

    return secure(await env.ASSETS.fetch(req));
  },
};
