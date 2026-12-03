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

const QUERY_OBJECTS = new Set(['webhooks', 'print_stats', 'extruder', 'heater_bed', 'display_status', 'virtual_sdcard']);
const HEATER_RE = /^SET_HEATER_TEMPERATURE HEATER=(extruder|heater_bed) TARGET=(\d{1,3}(?:\.\d+)?)$/;

export function limitsFrom(env = {}) {
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return { maxNozzle: num(env.MAX_NOZZLE_TEMP, 300), maxBed: num(env.MAX_BED_TEMP, 110) };
}

const deny = (status, reason) => ({ ok: false, status, reason });

/** Decide whether an /api request may be forwarded to Moonraker. */
export function checkApi(method, path, params, limits) {
  if (path.includes('..') || path.includes('//') || path.includes('\\')) return deny(400, 'Invalid path');
  const route = ROUTES.find(([m, re]) => m === method && re.test(path));
  if (!route) return deny(403, `${method} ${path} is not something this controller does`);

  if (path === '/printer/objects/query') {
    const keys = [...params.keys()];
    if (!keys.length || keys.some((k) => !QUERY_OBJECTS.has(k))) return deny(403, 'Only status objects can be queried');
  }
  if (path === '/server/files/list' && params.get('root') !== 'gcodes') return deny(403, 'Only the gcodes folder is listed');
  if (path === '/printer/print/start' && !params.get('filename')) return deny(400, 'Missing filename');
  if (isChunk(method, path) && !/^[0-9a-f]{64}$/.test(params.get('sha256') || '')) return deny(400, 'Missing chunk checksum');
  if (/\/finish$/.test(path) && !/^\d{1,4}$/.test(params.get('chunks') || '')) return deny(400, 'Missing chunk count');
  if (path === '/printer/gcode/script') {
    const m = HEATER_RE.exec(params.get('script') || '');
    if (!m) return deny(403, 'Only heater targets can be set from the web controller');
    const max = m[1] === 'extruder' ? limits.maxNozzle : limits.maxBed;
    if (Number(m[2]) > max) return deny(403, `Target ${m[2]}° is above the ${max}° limit for ${m[1]}`);
  }
  return { ok: true };
}

/** Map /cam/... to the printer's webcam path, or null if not a webcam path. */
export function camUpstream(pathname) {
  const rest = pathname.slice('/cam'.length);
  return /^\/webcam\d*\/[^.]*$/.test(rest) || /^\/webcam\d*\/?$/.test(rest) ? rest : null;
}
