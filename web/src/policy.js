// What the web controller is allowed to ask the printer to do.
// Everything not listed here is refused before it leaves Cloudflare, so a
// bug in the UI (or a stolen session) can't send arbitrary G-code.

const ROUTES = [
  ['GET', /^\/printer\/objects\/query$/],
  ['GET', /^\/server\/files\/list$/],
  ['GET', /^\/server\/files\/metadata$/],
  ['GET', /^\/server\/webcams\/list$/],
  ['POST', /^\/server\/files\/upload$/],
  ['POST', /^\/printer\/print\/(start|pause|resume|cancel)$/],
  ['POST', /^\/printer\/(emergency_stop|firmware_restart)$/],
  ['POST', /^\/printer\/gcode\/script$/],
  ['DELETE', /^\/server\/files\/gcodes\/[^/].*$/],
  // Print queue (Moonraker's job queue): back-to-back jobs on a belt printer.
  ['GET', /^\/server\/job_queue\/status$/],
  ['POST', /^\/server\/job_queue\/job$/],
  ['DELETE', /^\/server\/job_queue\/job$/],
  ['POST', /^\/server\/job_queue\/(start|pause)$/],
  // Large uploads: compressed chunks to the klipper-tunnel receiver on the printer.
  ['GET', /^\/klipper-tunnel\/upload\/?$/],
  ['POST', /^\/klipper-tunnel\/upload\/start$/],
  ['GET', /^\/klipper-tunnel\/upload\/[0-9a-f]{32}$/],
  ['PUT', /^\/klipper-tunnel\/upload\/[0-9a-f]{32}\/\d{1,4}$/],
  ['POST', /^\/klipper-tunnel\/upload\/[0-9a-f]{32}\/finish$/],
  ['DELETE', /^\/klipper-tunnel\/upload\/[0-9a-f]{32}$/],
];

/** Largest single chunk the Worker will relay (Cloudflare's own cap is 100 MB). */
export const CHUNK_MAX = 64 * 1024 * 1024;
export const isChunk = (method, path) => method === 'PUT' && path.startsWith('/klipper-tunnel/upload/');

const QUERY_OBJECTS = new Set(['webhooks', 'print_stats', 'extruder', 'heater_bed', 'display_status', 'virtual_sdcard', 'gcode_move', 'fan']);
const HEATER_RE = /^SET_HEATER_TEMPERATURE HEATER=(extruder|heater_bed) TARGET=(\d{1,3}(?:\.\d+)?)$/;
const LIGHT_RE = /^SET_LED LED=([A-Za-z0-9_-]{1,40}) WHITE=(0|1|0?\.\d{1,3})$/;
const LIGHT_NAME = /^[A-Za-z0-9_-]{1,40}$/;
const MACRO_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
// Live tuning, each with the range the page may send.
const TUNING = [
  [/^M220 S(\d{1,3})$/, 10, 300, 'Speed'],
  [/^M221 S(\d{1,3})$/, 50, 150, 'Flow'],
  [/^M106 S(\d{1,3})$/, 0, 255, 'Fan'],
];
const SAFE_FILE = /^[^/\\\0][^\\\0]{0,250}$/;

/**
 * Settings that decide what the page may do. Macros are opt-in: a button only
 * exists (and its macro is only allowed) when its variable names a macro.
 */
export function limitsFrom(env = {}) {
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const light = String(env.LIGHT_LED || '').trim();
  const macro = (v) => {
    const m = String(v || '').trim();
    return MACRO_NAME.test(m) ? m : '';
  };
  return {
    maxNozzle: num(env.MAX_NOZZLE_TEMP, 300),
    maxBed: num(env.MAX_BED_TEMP, 110),
    light: LIGHT_NAME.test(light) ? light : '',
    macros: {
      clear: macro(env.CLEAR_MACRO),
      gapUp: macro(env.GAP_UP_MACRO),
      gapDown: macro(env.GAP_DOWN_MACRO),
      load: macro(env.LOAD_MACRO),
      unload: macro(env.UNLOAD_MACRO),
    },
    loadMinTemp: num(env.LOAD_MIN_TEMP, 180),
  };
}

const deny = (status, reason) => ({ ok: false, status, reason });

/**
 * Decide whether an /api request may be forwarded to Moonraker.
 * May return a `guard`: 'idle' (refuse while printing) or 'hot' (idle and
 * the nozzle at least loadMinTemp). The Worker checks guards against the
 * printer's live state before forwarding.
 */
export function checkApi(method, path, params, limits) {
  if (path.includes('..') || path.includes('//') || path.includes('\\')) return deny(400, 'Invalid path');
  const route = ROUTES.find(([m, re]) => m === method && re.test(path));
  if (!route) return deny(403, `${method} ${path} is not something this controller does`);

  if (path === '/printer/objects/query') {
    const keys = [...params.keys()];
    const ok = (k) => QUERY_OBJECTS.has(k) || (limits.light && k === `led ${limits.light}`);
    if (!keys.length || keys.some((k) => !ok(k))) return deny(403, 'Only status objects can be queried');
  }
  if (path === '/server/files/list' && params.get('root') !== 'gcodes') return deny(403, 'Only the gcodes folder is listed');
  if (path === '/printer/print/start' && !params.get('filename')) return deny(400, 'Missing filename');
  if (isChunk(method, path) && !/^[0-9a-f]{64}$/.test(params.get('sha256') || '')) return deny(400, 'Missing chunk checksum');
  if (/\/finish$/.test(path) && !/^\d{1,4}$/.test(params.get('chunks') || '')) return deny(400, 'Missing chunk count');
  if (path === '/server/job_queue/job' && method === 'POST') {
    const names = (params.get('filenames') || '').split(',').filter(Boolean);
    if (!names.length || names.length > 50 || names.some((n) => !SAFE_FILE.test(n) || n.includes('..'))) return deny(400, 'Bad file list');
    if ([...params.keys()].some((k) => k !== 'filenames')) return deny(400, 'Only filenames can be queued');
  }
  if (path === '/server/job_queue/job' && method === 'DELETE') {
    const ids = params.get('job_ids') || '';
    if (!(params.get('all') === 'true' || /^[\w-]{1,40}(,[\w-]{1,40}){0,49}$/.test(ids))) return deny(400, 'Bad job id');
  }
  if (path === '/printer/gcode/script') return checkScript(params.get('script') || '', limits);
  return { ok: true };
}

function checkScript(script, limits) {
  const l = LIGHT_RE.exec(script);
  if (l) return l[1] === limits.light ? { ok: true } : deny(403, 'That light is not enabled for this controller');

  const m = HEATER_RE.exec(script);
  if (m) {
    const max = m[1] === 'extruder' ? limits.maxNozzle : limits.maxBed;
    if (Number(m[2]) > max) return deny(403, `Target ${m[2]}° is above the ${max}° limit for ${m[1]}`);
    return { ok: true };
  }

  for (const [re, lo, hi, what] of TUNING) {
    const t = re.exec(script);
    if (t) {
      const v = Number(t[1]);
      return v >= lo && v <= hi ? { ok: true } : deny(403, `${what} must be between ${lo} and ${hi}`);
    }
  }
  if (script === 'M107') return { ok: true };

  const mc = limits.macros || {};
  if (script && script === mc.gapUp) return { ok: true };
  if (script && script === mc.gapDown) return { ok: true };
  if (script && script === mc.clear) return { ok: true, guard: 'idle' };
  if (script && script === mc.unload) return { ok: true, guard: 'idle' };
  if (script && script === mc.load) return { ok: true, guard: 'hot' };

  return deny(403, 'That command is not something this controller sends');
}

/** Map /cam/... to the printer's webcam path, or null if not a webcam path. */
export function camUpstream(pathname) {
  const rest = pathname.slice('/cam'.length);
  return /^\/webcam\d*\/[^.]*$/.test(rest) || /^\/webcam\d*\/?$/.test(rest) ? rest : null;
}
