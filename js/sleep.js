// Sleep screen: when the DE1 goes to sleep, black out the skin and turn the
// tablet's brightness down to 0; when it wakes, put everything back.
//
// Decaid holds the screen on itself (its "Keep screen awake" setting is on by
// default and Android's own screen timeout is set to never), so the tablet only
// ever goes dark if the skin does it. Decent's reference skin (Streamline) does
// the same: a cover over the page plus PUT /api/v1/display/brightness 0.
import { subscribe, machineState } from './store.js';
import { api } from './api.js';

const KEY = 'jeen.brightness';     // the brightness to come back to, kept across restarts
const WAKE_GRACE_MS = 20000;       // after a tap, how long to wait for the machine to confirm

// States that mean the machine is properly awake. 'disconnected' and 'booting'
// are left out on purpose: a DE1 that drops off Bluetooth while asleep must not
// light the screen back up.
const AWAKE = new Set(['idle', 'heating', 'preheating', 'espresso', 'steam', 'hotWater', 'flush', 'steamRinse',
  'skipStep', 'cleaning', 'descaling', 'calibration', 'selfTest', 'airPurge', 'needsWater', 'error', 'busy', 'fwUpgrade']);

let el = null;
let dimmed = false;        // we turned the brightness down and owe a restore
let waking = 0;            // time of the tap that asked for a wake, 0 if none

function remembered() {
  try { const v = parseInt(localStorage.getItem(KEY), 10); return Number.isFinite(v) && v > 0 ? v : null; } catch (e) { return null; }
}
function remember(v) { try { localStorage.setItem(KEY, String(v)); } catch (e) { /* private mode */ } }

async function dim() {
  if (dimmed) return;
  dimmed = true;
  try {
    const d = await api.get('/api/v1/display');
    if (d && d.platformSupported && d.platformSupported.brightness === false) return;
    const cur = d && typeof d.requestedBrightness === 'number' ? d.requestedBrightness : null;
    if (cur > 0) remember(cur);
    await api.put('/api/v1/display/brightness', { brightness: 0 });
  } catch (e) { /* Decaid unreachable: the black cover still does most of the job */ }
}

async function restore() {
  if (!dimmed) return;
  dimmed = false;
  try { await api.put('/api/v1/display/brightness', { brightness: remembered() || 100 }); } catch (e) { /* Decaid also restores on wake */ }
}

function show() {
  if (el.classList.contains('gone')) el.classList.remove('gone');
  dim();
}
function hide() {
  if (!el.classList.contains('gone')) el.classList.add('gone');
  restore();
}

function update() {
  const st = machineState();
  if (st === 'sleeping') {
    // A tap just asked for a wake: stay lit while the machine catches up,
    // but go dark again if it never does.
    if (waking && Date.now() - waking < WAKE_GRACE_MS) return;
    waking = 0;
    show();
  } else if (AWAKE.has(st)) {
    waking = 0;
    hide();
  }
}

// Tapping the black screen wakes the machine. app.js's presence() handler sends
// the wake itself on pointerdown; here we only light the screen straight away.
function onTap(ev) {
  ev.preventDefault();
  ev.stopPropagation();
  lightUp();
}
// Also used when the tablet screen comes back on (power button) after Android put it to sleep:
// app.js wakes the machine on visibilitychange, and the screen should not sit at brightness 0 meanwhile.
function lightUp() {
  waking = Date.now();
  hide();
  setTimeout(update, WAKE_GRACE_MS + 100);
}

export function initSleep(root) {
  el = document.createElement('div');
  el.className = 'sleep gone';
  el.setAttribute('role', 'button');
  el.setAttribute('aria-label', 'Machine asleep. Tap to wake.');
  el.innerHTML = '<span class="sleep-note">Asleep · tap to wake</span>';
  el.addEventListener('click', onTap);
  root.appendChild(el);
  subscribe(update);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && machineState() === 'sleeping') lightUp();
  });
  update();
}
