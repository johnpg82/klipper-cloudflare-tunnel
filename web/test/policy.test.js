import assert from 'node:assert/strict';
import { test } from 'node:test';
import { camUpstream, checkApi, limitsFrom } from '../src/policy.js';

const L = limitsFrom({});
const q = (s) => new URLSearchParams(s);
const allowed = (m, p, s = '') => checkApi(m, p, q(s), L).ok;

test('status and file calls the UI makes are allowed', () => {
  assert.ok(allowed('GET', '/printer/objects/query', 'webhooks&print_stats&extruder&heater_bed&display_status&virtual_sdcard'));
  assert.ok(allowed('GET', '/server/files/list', 'root=gcodes'));
  assert.ok(allowed('GET', '/server/files/metadata', 'filename=a.gcode'));
  assert.ok(allowed('POST', '/server/files/upload'));
  assert.ok(allowed('POST', '/printer/print/start', 'filename=a.gcode'));
  for (const a of ['pause', 'resume', 'cancel']) assert.ok(allowed('POST', `/printer/print/${a}`));
  assert.ok(allowed('POST', '/printer/emergency_stop'));
  assert.ok(allowed('DELETE', '/server/files/gcodes/sub/a.gcode'));
});

test('anything else is refused', () => {
  assert.ok(!allowed('POST', '/machine/reboot'));
  assert.ok(!allowed('POST', '/machine/services/restart', 'service=klipper'));
  assert.ok(!allowed('GET', '/server/files/config/printer.cfg'));
  assert.ok(!allowed('GET', '/server/files/list', 'root=config'));
  assert.ok(!allowed('DELETE', '/server/files/config/printer.cfg'));
  assert.ok(!allowed('DELETE', '/server/files/gcodes/../config/printer.cfg'));
  assert.ok(!allowed('GET', '/printer/objects/query', 'configfile'));
  assert.ok(!allowed('POST', '/printer/print/start'));
  assert.ok(!allowed('GET', '/printer/print/start', 'filename=a'));
});

test('G-code is limited to heater targets within limits', () => {
  const g = (s) => allowed('POST', '/printer/gcode/script', `script=${encodeURIComponent(s)}`);
  assert.ok(g('SET_HEATER_TEMPERATURE HEATER=extruder TARGET=210'));
  assert.ok(g('SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=0'));
  assert.ok(!g('SET_HEATER_TEMPERATURE HEATER=extruder TARGET=350'));
  assert.ok(!g('SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=120'));
  assert.ok(!g('SET_HEATER_TEMPERATURE HEATER=extruder TARGET=200\nG28'));
  assert.ok(!g('G1 Z-10'));
  assert.ok(!g('FIRMWARE_RESTART'));
  const custom = limitsFrom({ MAX_NOZZLE_TEMP: '260', MAX_BED_TEMP: 'nonsense' });
  assert.deepEqual(custom, { maxNozzle: 260, maxBed: 110 });
  assert.ok(!checkApi('POST', '/printer/gcode/script', q('script=SET_HEATER_TEMPERATURE HEATER=extruder TARGET=270'), custom).ok);
});

test('camera proxy only reaches webcam paths', () => {
  assert.equal(camUpstream('/cam/webcam/'), '/webcam/');
  assert.equal(camUpstream('/cam/webcam2/stream'), '/webcam2/stream');
  assert.equal(camUpstream('/cam/printer/objects/query'), null);
  assert.equal(camUpstream('/cam/webcam/../server/files'), null);
});

test('large-upload receiver routes are narrow', () => {
  const id = '0123456789abcdef0123456789abcdef', sha = 'f'.repeat(64);
  assert.ok(allowed('GET', '/klipper-tunnel/upload/'));
  assert.ok(allowed('POST', '/klipper-tunnel/upload/start'));
  assert.ok(allowed('PUT', `/klipper-tunnel/upload/${id}/12`, `sha256=${sha}`));
  assert.ok(allowed('POST', `/klipper-tunnel/upload/${id}/finish`, 'chunks=3'));
  assert.ok(allowed('GET', `/klipper-tunnel/upload/${id}`));
  assert.ok(allowed('DELETE', `/klipper-tunnel/upload/${id}`));
  assert.ok(!allowed('PUT', `/klipper-tunnel/upload/${id}/12`));
  assert.ok(!allowed('PUT', `/klipper-tunnel/upload/${id}/12`, 'sha256=xyz'));
  assert.ok(!allowed('POST', `/klipper-tunnel/upload/${id}/finish`));
  assert.ok(!allowed('PUT', '/klipper-tunnel/upload/NOTANID/1', `sha256=${sha}`));
  assert.ok(!allowed('PUT', `/klipper-tunnel/upload/${id}/../../x`, `sha256=${sha}`));
  assert.ok(!allowed('PUT', '/server/files/upload', `sha256=${sha}`));
  assert.ok(!allowed('GET', '/klipper-tunnel/other'));
});
