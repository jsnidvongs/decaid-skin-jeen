// Live machine state shared by every page.
import { api, stream } from './api.js';

const listeners = new Set();
export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
let pending = null;
function emit(kind) {
  // Live frames arrive ~10 times a second; batch them into one paint per frame.
  if (kind === 'live') {
    if (pending) return;
    pending = requestAnimationFrame(() => { pending = null; listeners.forEach((f) => f('live')); });
    return;
  }
  listeners.forEach((f) => f(kind));
}

export const S = {
  online: false,          // REST reachable
  machineLinked: false,   // snapshot socket open
  machine: null,          // latest /ws/v1/machine/snapshot frame
  scale: { connected: false, weight: null, flow: null, battery: null },
  water: null,            // { currentLevel, refillLevel } in mm
  workflow: null,
  shotState: null,        // latest /ws/v1/machine/shotState frame
  shot: null,             // { start, points: [], frames: [] } while pouring and right after
  lastShotId: null,
};

// The DE1 tank reads in mm. Decaid passes on the raw sensor value. Decent's own app adds
// 5 mm to it, because the sensor sits a few mm above the pump's uptake point, and its
// mm-to-ml table is built on that corrected number. Jeen's formula follows the same
// table, so the skin adds the same 5 mm before converting.
// Volume (ml) = mm x 22 + mm^1.52.
// "Full" is what Jeen's own tank reads when filled to the brim: 34.9 mm raw (measured
// 2026-12-01), which the formula puts at about 1150 ml. 0% is a sensor reading of 0 mm
// (about 120 ml left below the sensor), and the percentage is the formula's volume
// between those two points.
export const WATER_SENSOR_OFFSET_MM = 5;
export const WATER_FULL_RAW_MM = 34.9;
export function waterMl(rawMm) {
  const h = Math.max(0, (+rawMm || 0) + WATER_SENSOR_OFFSET_MM);
  return h * 22 + Math.pow(h, 1.52);
}
export const WATER_FULL_ML = waterMl(WATER_FULL_RAW_MM);
const WATER_EMPTY_ML = waterMl(0);

export const machineState = () => (S.machine && S.machine.state && S.machine.state.state) || 'disconnected';
export const machineSub = () => (S.machine && S.machine.state && S.machine.state.substate) || '';

export function waterPct() {
  if (!S.water || S.water.currentLevel == null) return null;
  return waterPctOf(S.water.currentLevel);
}
export const waterPctOf = (rawMm) => Math.max(0, Math.min(100, Math.round(((waterMl(rawMm) - WATER_EMPTY_ML) / (WATER_FULL_ML - WATER_EMPTY_ML)) * 100)));
// The skin warns at this level (Jeen's choice), or at the machine's own refill level if that is higher.
export const REFILL_ALERT_MM = 8;

export function waterLow() {
  if (machineState() === 'needsWater') return true;
  if (!S.water || S.water.currentLevel == null) return false;
  return S.water.currentLevel <= Math.max(REFILL_ALERT_MM, S.water.refillLevel || 0);
}
export function heating() {
  const st = machineState();
  if (st === 'heating' || st === 'preheating') return true;
  return false;
}
export function heatProgress() {
  const m = S.machine;
  if (!m || !m.targetGroupTemperature) return 0;
  const start = 20;
  return Math.max(0, Math.min(1, (m.groupTemperature - start) / (m.targetGroupTemperature - start)));
}

function t(ts) { return ts ? Date.parse(ts) : Date.now(); }

function onMachine(m) {
  const prev = machineState();
  S.machine = m;
  const now = machineState();
  if (now === 'espresso' && prev !== 'espresso') {
    S.shot = { start: t(m.timestamp), points: [], frames: [], done: false };
    S.lastShotId = null;
  }
  if (S.shot && !S.shot.done && now === 'espresso') {
    const time = (t(m.timestamp) - S.shot.start) / 1000;
    const last = S.shot.frames[S.shot.frames.length - 1];
    if (!last || last.frame !== m.profileFrame) S.shot.frames.push({ frame: m.profileFrame, t: time });
    S.shot.points.push({
      t: time, p: m.pressure, f: m.flow, temp: m.mixTemperature, group: m.groupTemperature,
      w: S.scale.connected ? S.scale.weight : null, wf: S.scale.connected ? S.scale.flow : null,
    });
  }
  if (S.shot && !S.shot.done && prev === 'espresso' && now !== 'espresso') {
    S.shot.done = true;
    S.shot.end = t(m.timestamp);
    emit('shotDone');
    // Decaid stores the shot when it ends; fetch its id so the rating can be saved.
    setTimeout(async () => {
      try { const s = await api.latestShot(); if (s) { S.lastShotId = s.id; emit('change'); } } catch (e) { /* offline */ }
    }, 1500);
  }
  emit(prev !== now ? 'change' : 'live');
}

function onScale(f) {
  if (f.status) { S.scale.connected = f.status === 'connected'; emit('change'); return; }
  const was = S.scale.connected;
  S.scale.connected = true;
  S.scale.weight = f.weight;
  S.scale.flow = f.weightFlow != null ? f.weightFlow : f.flow;
  if (f.batteryLevel != null) S.scale.battery = f.batteryLevel;
  emit(was ? 'live' : 'change');
}

export async function refreshWorkflow() {
  try { S.workflow = await api.workflow(); emit('change'); } catch (e) { /* offline */ }
  return S.workflow;
}

export async function patchWorkflow(patch) {
  S.workflow = await api.patchWorkflow(patch);
  emit('change');
  return S.workflow;
}

export function start() {
  stream('/ws/v1/machine/snapshot', onMachine, (up) => { S.machineLinked = up; if (!up) S.machine = null; emit('change'); });
  stream('/ws/v1/scale/snapshot', onScale, (up) => { if (!up) { S.scale.connected = false; emit('change'); } });
  stream('/ws/v1/machine/waterLevels', (w) => { S.water = w; emit('change'); });
  stream('/ws/v1/machine/shotState', (f) => { S.shotState = f; emit('change'); });
  const ping = async () => {
    try {
      if (!S.water) S.water = await api.get('/api/v1/machine/waterLevels').catch(() => null);
      if (!S.workflow) S.workflow = await api.workflow();
      if (!S.online) { S.online = true; emit('change'); }
    } catch (e) {
      if (S.online) { S.online = false; emit('change'); }
    }
  };
  ping();
  setInterval(ping, 5000);
}

export function notify(kind) { emit(kind || 'change'); }
