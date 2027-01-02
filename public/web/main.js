// SPDX-License-Identifier: GPL-2.0-or-later
// gc-webgpu page: starts one emulator instance (or two, for the comparison view), shows the picture,
// feeds the controller, and reports speed.
import * as S from './shared.js';
import { isStateFile, makeStateFile, STREAM_SLOT_VERSION } from './state-files.js';
import { removeSlotFile, removeSlotRecord, slotIdentity, slotLockAvailable, withStateSlot } from './state-slots.js';
import { emulatorMemoryBudget } from './memory-budget.js';
import { attachAudio, detachAudio, audioStatus } from '../audio/audio.js';
import { initGPU, GpuRenderer } from './gpu.js';
import { ubeAdv, mountAdvanced } from './advanced.js';
import './analytics.js';
const track = (e, p) => window.gcwTrack?.(e, { game: window.gcwGameLabel || 'own game', ...p });

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
// Ube Lab (web/lab.js) sets test settings in window.ubeOverrides; otherwise they come from the address
const ubeOverrides = (window.ubeOverrides ||= {});
const ubeCore = () => (ubeParam('core') === 'shipped' ? 'shipped' : 'next');
const ubeParam = (k) => (k in ubeOverrides ? String(ubeOverrides[k]) : params.has(k) ? params.get(k) : null);
const logEl = $('log');
const ubeLogQueue = [];
let snapshotBusy = false;
function log(s) {
  logEl.textContent += s + '\n';
  ubeLogQueue.push(s); if (ubeLogQueue.length > 400) ubeLogQueue.splice(0, ubeLogQueue.length - 400);   // Ube change: for reports
  if (/\[startup\]|booted|WebGPU adapter/.test(s)) setTimeout(() => window.saveReport?.(), 0);
  if (logEl.textContent.length > 20000) logEl.textContent = logEl.textContent.slice(-15000);
  logEl.scrollTop = logEl.scrollHeight;
}

// ------------------------------------------------------------------ controller
// Three sources feed controller port 1: the keyboard, the on-screen buttons and a game controller
// (Gamepad API). Each source keeps its own values; the emulator gets the larger of them per input.
const KEYS = {   // keyboard code -> pad input
  KeyX: 'A', KeyZ: 'B', KeyS: 'X', KeyA: 'Y', KeyD: 'Z', Enter: 'Start', KeyQ: 'L', KeyW: 'R',
  ArrowUp: 'MU', ArrowDown: 'MD', ArrowLeft: 'ML', ArrowRight: 'MR',
  KeyI: 'CU', KeyK: 'CD', KeyJ: 'CL', KeyL: 'CR',
  KeyT: 'DU', KeyG: 'DD', KeyF: 'DL', KeyH: 'DR',
};
const LABELS = { A: 'A', B: 'B', X: 'X', Y: 'Y', Z: 'Z', Start: 'Start', L: 'L', R: 'R',
  MU: 'Stick ↑', MD: 'Stick ↓', ML: 'Stick ←', MR: 'Stick →', CU: 'C ↑', CD: 'C ↓', CL: 'C ←', CR: 'C →',
  DU: 'D-pad ↑', DD: 'D-pad ↓', DL: 'D-pad ←', DR: 'D-pad →' };
const keyName = (code) => code.replace('Key', '').replace('Arrow', '').replace('Enter', '⏎');
const N = S.PAD_INPUTS.length;
const idx = Object.fromEntries(S.PAD_INPUTS.map((n, i) => [n, i]));
const fromKeys = new Float32Array(N), fromTouch = new Float32Array(N), fromPad = new Float32Array(N);
const padState = new Float32Array(N);
const padButtons = {};
function commit() {
  for (let i = 0; i < N; i++) padState[i] = Math.max(fromKeys[i], fromTouch[i], fromPad[i]);
  for (const [n, b] of Object.entries(padButtons)) b.classList.toggle('on', padState[idx[n]] > 0.3);
  for (const inst of instances) inst.writePad();
}
function setTouch(name, v) {
  fromTouch[idx[name]] = v;
  if (name === 'L' || name === 'R') fromTouch[idx[name + 'A']] = v;  // a full press is full travel too
  commit();
}
{
  const pad = $('pad');
  const groups = [['Buttons', ['A', 'B', 'X', 'Y', 'Z', 'Start', 'L', 'R']], ['Control stick', ['ML', 'MU', 'MD', 'MR']],
    ['C-stick', ['CL', 'CU', 'CD', 'CR']], ['D-pad', ['DL', 'DU', 'DD', 'DR']]];
  for (const [title, names] of groups) {
    const sep = document.createElement('div'); sep.className = 'sep'; sep.textContent = title; pad.appendChild(sep);
    for (const n of names) {
      const b = document.createElement('button');
      const key = Object.keys(KEYS).find((k) => KEYS[k] === n);
      b.innerHTML = `${LABELS[n]}<small>${keyName(key)}</small>`;
      b.title = `${LABELS[n]} — keyboard: ${keyName(key)}`;
      b.addEventListener('pointerdown', (e) => { e.preventDefault(); b.setPointerCapture(e.pointerId); setTouch(n, 1); });
      const up = () => setTouch(n, 0);
      b.addEventListener('pointerup', up); b.addEventListener('pointercancel', up); b.addEventListener('lostpointercapture', up);
      padButtons[n] = b; pad.appendChild(b);
    }
  }
}

// Keyboard. Opposite directions: the key pressed last wins (no cancelling out), so quick turnarounds
// work. Hold Shift for a half tilt of both sticks (walking, tilt attacks, precise aiming).
const held = new Map();  // pad input -> time it was pressed
let shift = false;
function keyboardToPad() {
  fromKeys.fill(0);
  const amount = shift ? 0.5 : 1;
  const axis = (neg, pos) => {
    const a = held.get(neg), b = held.get(pos);
    if (a === undefined && b === undefined) return;
    if (b === undefined || (a !== undefined && a > b)) fromKeys[idx[neg]] = amount; else fromKeys[idx[pos]] = amount;
  };
  axis('ML', 'MR'); axis('MU', 'MD'); axis('CL', 'CR'); axis('CU', 'CD');
  for (const n of held.keys()) {
    if (/^[MC][UDLR]$/.test(n)) continue;
    fromKeys[idx[n]] = 1;
    if (n === 'L' || n === 'R') fromKeys[idx[n + 'A']] = 1;
  }
  commit();
}
addEventListener('keydown', (e) => {
  if ($('settings-panel').open) return;
  if (e.key === 'Shift') { shift = true; keyboardToPad(); return; }
  const n = KEYS[e.code];
  if (n && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    if (!e.repeat) {
      held.set(n, performance.now());
      keyboardToPad();
      if (!e.altKey) dispatchEvent(new Event('gcw:physical-input'));
    }
  }
});
addEventListener('keyup', (e) => {
  if (e.key === 'Shift') { shift = false; keyboardToPad(); return; }
  const n = KEYS[e.code];
  if (n) { e.preventDefault(); held.delete(n); keyboardToPad(); }
});
addEventListener('blur', () => { held.clear(); shift = false; fromTouch.fill(0); keyboardToPad(); });

// Game controllers (standard mapping: Xbox / PlayStation / Switch Pro layout). Buttons by position:
// bottom = A, left = B, right = X, top = Y; RB / LB = Z; LT / RT = analog L / R (click at 90 %);
// Start / Options = Start; left stick = control stick; right stick = C-stick; D-pad = D-pad.
const DEAD = 0.12;
function stick(x, y, l, r, u, d) {
  const m = Math.hypot(x, y);
  if (m < DEAD) return;
  const k = Math.min(1, (m - DEAD) / (1 - DEAD)) / m;  // radial dead zone, rescaled to full range
  x *= k; y *= k;
  fromPad[idx[l]] = Math.max(0, -x); fromPad[idx[r]] = Math.max(0, x);
  fromPad[idx[u]] = Math.max(0, -y); fromPad[idx[d]] = Math.max(0, y);
}
let padName = '';
function pollGamepads() {
  const gp = [...(navigator.getGamepads?.() || [])].find((g) => g && g.connected);
  const name = gp ? gp.id.replace(/\s*\(.*\)\s*/g, ' ').trim() : '';
  if (name !== padName) { padName = name; $('padinfo').textContent = name ? `Game controller: ${name}` : ''; }
  if (!gp) { if (fromPad.some((v) => v)) { fromPad.fill(0); commit(); } return; }
  const prev = fromPad.slice();
  fromPad.fill(0);
  const b = (i) => gp.buttons[i] ? gp.buttons[i].value : 0;
  const on = (i) => (gp.buttons[i] && gp.buttons[i].pressed ? 1 : 0);
  fromPad[idx.A] = on(0); fromPad[idx.B] = on(2); fromPad[idx.X] = on(1); fromPad[idx.Y] = on(3);
  fromPad[idx.Z] = Math.max(on(4), on(5)); fromPad[idx.Start] = on(9);
  fromPad[idx.LA] = b(6); fromPad[idx.RA] = b(7);
  fromPad[idx.L] = b(6) > 0.9 ? 1 : 0; fromPad[idx.R] = b(7) > 0.9 ? 1 : 0;
  fromPad[idx.DU] = on(12); fromPad[idx.DD] = on(13); fromPad[idx.DL] = on(14); fromPad[idx.DR] = on(15);
  stick(gp.axes[0] || 0, gp.axes[1] || 0, 'ML', 'MR', 'MU', 'MD');
  stick(gp.axes[2] || 0, gp.axes[3] || 0, 'CL', 'CR', 'CU', 'CD');
  // React to a new mapped press, not just connecting a controller or minor stick drift.
  if (fromPad.some((v, i) => v > 0.25 && prev[i] <= 0.25))
    dispatchEvent(new Event('gcw:physical-input'));
  for (let i = 0; i < N; i++) if (fromPad[i] !== prev[i]) { commit(); break; }
}
// Poll often (not only per animation frame) so input is not tied to the page's refresh rate.
setInterval(pollGamepads, 4);
addEventListener('gamepadconnected', pollGamepads);
addEventListener('gamepaddisconnected', pollGamepads);

// ------------------------------------------------------------------ emulator instance
const instances = [];
class Instance {
  constructor(backend, label) {
    this.backend = backend;          // 'software' | 'webgpu'
    this.label = label;
    this.ready = false; this.heap = null; this.shared = 0; this.lastSeq = 0; this.frames = 0;
    const view = document.createElement('div'); view.className = 'view';
    this.canvas = document.createElement('canvas'); this.canvas.width = 640; this.canvas.height = 480;
    const tag = document.createElement('div'); tag.className = 'tag'; tag.textContent = label;
    view.append(this.canvas, tag); $('views').appendChild(view); this.view = view;
    // Ube change: Ube's own rebuilt core (web/next/) is the default; ?core=shipped runs gamecube-webgpu's original build
    const wurl = new URL(ubeCore() === 'next' ? './next/host-worker.js' : './host-worker.js', import.meta.url);
    const budget = emulatorMemoryBudget({
      coarse: matchMedia('(pointer:coarse)').matches,
      userAgent: navigator.userAgent, platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints,
      override: params.has('mem') ? +params.get('mem') : undefined,
    });
    wurl.searchParams.set('mem', String(budget.initialMiB));
    wurl.searchParams.set('cardWriter', instances.length ? '0' : '1');
    if (budget.fixed) wurl.searchParams.set('grow', '0');
    this.worker = new Worker(wurl, { type: 'module' });
    this.readyPromise = new Promise((res) => { this._res = res; });
    // Ube change: say in the log when the core is slow to report ready, so a stuck start shows where it stopped.
    const t0 = performance.now();
    const watch = setInterval(() => { if (this.ready) return clearInterval(watch); log(`[${label}] [startup] still waiting for the core: ${this.heap ? 'memory shared' : 'no memory yet'}, ${this.coreReady ? 'core ready' : 'core not ready'} after ${Math.round((performance.now() - t0) / 1000)} s`); }, 15000);
    this.worker.onmessage = (e) => this.onMessage(e.data);
    this.worker.onerror = (e) => log(`[${label}] worker error: ${e.message}`);
  }
  onMessage(m) {
    if (m.t === 'fsdata') { const r = this.fsWait?.[m.id]; if (r) { delete this.fsWait[m.id]; r(m.data); } return; }
    if (m.t === 'card-saved') { notice('In-game save stored in this browser.'); return; }
    if (m.t === 'card-error') {
      log(`[${this.label}] Memory-card storage error: ${m.s}`);
      notice('Could not access browser storage for in-game saves. Progress may not survive closing this page.');
      return;
    }
    if (m.t === 'hb') { this.hb = { t: performance.now(), d: m.d }; return; }
    if (m.t === 'log') { if (!/^\s*$/.test(m.s)) log(`[${this.label}] ${m.s}`); }
    else if (m.t === 'fatal') { log(`[${this.label}] FATAL ${m.s}`); $('info').textContent = 'The emulator core failed to start: ' + m.s; }
    else if (m.t === 'memory') {
      this.heap = m.buffer; this.shared = m.shared;
      this.u8 = new Uint8Array(m.buffer); this.u32 = new Uint32Array(m.buffer); this.i32 = new Int32Array(m.buffer); this.f32 = new Float32Array(m.buffer);
      // Ube change: ?sound=0 leaves the sound unattached, for testing whether sound affects a freeze.
      if (m.audio && instances[0] === this && params.get('sound') !== '0') attachAudio(m.buffer, m.audio);  // sound from the first picture only
      this.maybeReady();
    } else if (m.t === 'notify') {
      if (m.kind === 'ready') { this.coreReady = true; log(`[${this.label}] [startup] core ready`); this.maybeReady(); }
      else if (m.kind === 'title') this.title = m.text;
      else log(`[${this.label}] ${m.kind}: ${m.text}`);
      if (m.kind === 'error' || m.kind === 'alert') $('info').textContent = m.text;
    }
  }
  maybeReady() { if (this.heap && this.coreReady && !this.ready) { this.ready = true; this._res(); } }
  cmd(text) { this.worker.postMessage({ t: 'cmd', text }); }
  // read / write / remove a file in the emulator's in-memory file system (save states)
  fs(t, path, data, mode) {
    const id = (this.fsId = (this.fsId || 0) + 1);
    return new Promise((res) => { (this.fsWait ||= {})[id] = res; this.worker.postMessage({ t, id, path, data, mode }); });
  }
  async diskState(mode, path) {
    let timer;
    try {
      const result = await Promise.race([this.fs('disk-state', path, null, mode),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The emulator did not answer. Reopen the game before trying again.')), 75000); })]);
      if (!result?.ok) throw new Error(result?.error || 'The emulator did not finish the snapshot.');
      return result;
    } finally { clearTimeout(timer); }
  }
  removeDiskState(path) { this.worker.postMessage({ t: 'disk-remove', path }); }
  writePad() { if (this.ready) this.f32.set(padState, (this.shared + S.PAD) >> 2); }
  boot(file, name) {
    this.cmd('set backend ' + ({ webgpu: 'WebGPU', software: 'Software Renderer', none: 'Null' })[this.backend]);
    this.cmd('set cpu ' + $('cpu').value);
    this.cmd('set dualcore ' + ($('dual').checked ? 1 : 0));
    this.cmd('set ir ' + $('ir').value);
    this.cmd('set speed ' + ($('uncap').checked ? 0 : 1));
    Atomics.store(this.u32, (this.shared + S.JIT_OFF) >> 2, ubeJitOff());
    // Ube change: translator tuning (?tune=hot,batch,slices,max), only on a core that has the tuning words
    if (this.u32[(this.shared + S.TUNE + 28) >> 2] === 0x31454255) {
      // default: translate at most 8 blocks per time slice, so scene changes do not stall in one long burst
      const t = String(ubeParam('tune') ?? '24,32,12,8').split(',').map((x) => Math.max(0, Number(x) || 0));
      for (let k = 0; k < 4; k++) this.u32[((this.shared + S.TUNE) >> 2) + k] = t[k] || 0;
    }
    this.meas = null; this.speedAvg = null; this.pending = null;
    // release a core that is waiting for a frame go-ahead, so it can stop
    this.releaseFrameWait();
    this.worker.postMessage({ t: 'file', file, name, ini: ubeGameIni() });
    log(`[${this.label}] [startup] game sent to the core (${file.size} bytes)`);   // Ube change: startup trail for reports
  }
  releaseFrameWait() {
    Atomics.store(this.u32, (this.shared + S.ABORT_WAIT) >> 2, 1);
    Atomics.notify(this.i32, (this.shared + S.SW_ACK) >> 2); Atomics.notify(this.i32, (this.shared + S.FRAMES_DONE) >> 2);
  }
  stopAndFlush() {
    if (!this.ready) return Promise.resolve();
    this.releaseFrameWait();
    let timeout;
    const deadline = new Promise(resolve => {
      timeout = setTimeout(() => resolve('the emulator did not confirm the save'), 10000);
    });
    return Promise.race([this.fs('stop-and-flush'), deadline]).finally(() => clearTimeout(timeout));
  }
  stat(off) { return this.f32[(this.shared + off) >> 2]; }
  shown() { return this.gpu ? this.gpu.stats.frames : this.frames; }
  state() { return Atomics.load(this.u32, (this.shared + S.CORE_STATE) >> 2); }
  // Software renderer output: copy the newest finished frame out of shared memory.
  drawSoftware() {
    const seq = Atomics.load(this.u32, (this.shared + S.SW_SEQ) >> 2);
    if (seq === this.lastSeq) return false;
    this.lastSeq = seq; this.frames++;
    const w = this.u32[(this.shared + S.SW_W) >> 2], h = this.u32[(this.shared + S.SW_H) >> 2];
    const ptr = this.u32[((this.shared + S.SW_PTR) >> 2) + (seq & 1)];
    if (!w || !h) return false;
    if (!this.ctx2d) this.ctx2d = this.canvas.getContext('2d', { willReadFrequently: true });
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; this.image = null; }
    if (!this.image) this.image = this.ctx2d.createImageData(w, h);
    this.image.data.set(this.u8.subarray(ptr, ptr + w * h * 4));
    this.ctx2d.putImageData(this.image, 0, 0);
    if (comparing()) { this.pending = this.image; this.pendingSeq = seq; compareStep(); }
    return true;
  }
  // WebGPU renderer: created once the core's memory is visible; tells the core what the GPU can do.
  async setupGpu() {
    const gpu = await initGPU();
    this.u32[(this.shared + S.GPU_CAPS) >> 2] = gpu.dualSrc ? 1 : 0;
    this.gpu = new GpuRenderer(gpu, this.canvas, this.heap, this.shared, (m) => log(`[${this.label}] ${m}`));
    this.gpuInfo = gpu.info;
    if (comparing()) this.gpu.onPresent = () => {   // keep a copy of the picture, hold the core until it is compared
      if (!this.cap) { this.cap = document.createElement('canvas'); this.cap.width = 640; this.cap.height = 480; this.cap2d = this.cap.getContext('2d', { willReadFrequently: true }); }
      this.cap2d.drawImage(this.canvas, 0, 0, 640, 480);
      this.pending = this.cap2d.getImageData(0, 0, 640, 480);
      compareStep();
    };
  }
  destroy() { if (this.heap) detachAudio(this.heap); if (this.gpu) this.gpu.destroy(); this.worker.terminate(); this.view.remove(); }
}

// iPhone and iPad browsers (all of them run Safari's engine) crashed on the translator's block chaining
// (WebAssembly tail calls) in 2026; see below for the automatic retry. ?jitoff=N overrides.
function isIOS() { return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
// Ube: block linking is now tried on iPhone too (Safari has changed a lot since it crashed). If a session that had
// it on ends without a clean exit (the tab was killed), it is switched off on this device and the event reported.
const UBE_CHAIN_KEY = 'ube-ios-chain';
let ubeChainCrash = null;
try {
  const last = JSON.parse(localStorage.getItem('gcw-last') || 'null');
  if (last && !last.clean && last.game && isIOS() && (Number(last.jitoff) & 2) === 0 && localStorage.getItem(UBE_CHAIN_KEY) !== 'crashed') {
    localStorage.setItem(UBE_CHAIN_KEY, 'crashed'); ubeChainCrash = { game: last.game, time: last.time, stats: last.stats, memMiB: last.memMiB };
  }
} catch {}
function defaultJitOff() { try { return isIOS() && localStorage.getItem(UBE_CHAIN_KEY) === 'crashed' ? 2 : 0; } catch { return isIOS() ? 2 : 0; } }

// Emulator memory: 640 MiB on computers, 384 MiB (fixed) on phones and tablets (whose browsers kill tabs that
// take too much); ?mem=N overrides.

// ------------------------------------------------------------------ comparison view
// Both instances run in lockstep: each shows frame N and waits. When both pictures are here they are
// compared pixel by pixel, the result is shown, and both are released to draw frame N+1.
const comparing = () => $('renderer').value === 'compare';
const cmp = { frames: 0, last: null };
function compareStep() {
  const g = instances.find((i) => i.backend === 'webgpu'), s = instances.find((i) => i.backend === 'software');
  if (!g || !s || !g.pending || !s.pending) return;
  const a = g.pending.data, b = s.pending.data, w = s.pending.width, h = s.pending.height;
  let dc = $('diffcanvas');
  if (!dc) {
    const view = document.createElement('div'); view.className = 'view'; dc = document.createElement('canvas'); dc.id = 'diffcanvas';
    const tag = document.createElement('div'); tag.className = 'tag'; tag.textContent = 'Difference (brighter = more different)';
    view.append(dc, tag); $('views').appendChild(view);
  }
  if (dc.width !== w || dc.height !== h) { dc.width = w; dc.height = h; }
  const ctx = dc.getContext('2d'), out = ctx.createImageData(w, h), o = out.data;
  let any = 0, big = 0, max = 0, sum = 0;
  const same = g.pending.width === w && g.pending.height === h;
  if (same) for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (d) { any++; if (d > 16) big++; if (d > max) max = d; sum += d; }
    const v = Math.min(255, d * 4); o[i] = v; o[i + 1] = d > 16 ? 0 : v; o[i + 2] = d > 16 ? 0 : v; o[i + 3] = 255;
  }
  ctx.putImageData(out, 0, 0);
  const n = w * h;
  cmp.frames++;
  cmp.last = { frame: cmp.frames, pixels: n, differing: any, clearlyDifferent: big, maxDifference: max, meanDifference: sum / n };
  $('diff').textContent = same ? `Frame ${cmp.frames}: ${big.toLocaleString()} of ${n.toLocaleString()} pixels (${(100 * big / n).toFixed(2)}%) clearly differ from the Software renderer (more than 16/255 in a channel); ${any.toLocaleString()} (${(100 * any / n).toFixed(1)}%) differ at all; largest difference ${max}/255.` : 'The two pictures have different sizes; nothing compared.';
  g.pending = null; s.pending = null;
  g.gpu.ack();
  Atomics.store(s.u32, (s.shared + S.SW_ACK) >> 2, s.pendingSeq); Atomics.notify(s.i32, (s.shared + S.SW_ACK) >> 2);
}

// ------------------------------------------------------------------ page logic
let current = null;   // { file, name }
function wantedBackends() {
  const r = $('renderer').value;
  return r === 'compare' ? ['webgpu', 'software'] : [r];
}
let startGeneration = 0;
async function start() {
  if (snapshotBusy) return;
  const generation = ++startGeneration;
  if (instances.length) {
    const errors = (await Promise.all(instances.map(i => i.stopAndFlush()))).filter(Boolean);
    if (generation !== startGeneration) return;
    if (errors.length) { notice('Could not restart while saving: ' + errors.join('; ')); return; }
  }
  for (const i of instances) i.destroy();
  instances.length = 0;
  const names = { webgpu: 'WebGPU', software: 'Software renderer', none: 'No picture' };
  for (const b of wantedBackends()) instances.push(new Instance(b, names[b]));
  $('info').textContent = 'Loading the emulator core…';
  await Promise.all(instances.map((i) => i.readyPromise));
  if (generation !== startGeneration) return;
  try {
    for (const i of instances) if (i.backend === 'webgpu') await i.setupGpu();
    if (generation !== startGeneration) return;
  } catch (e) {
    if (generation !== startGeneration) return;
    log(String(e.stack || e));
    if ($('renderer').value === 'webgpu') return fallBack('WebGPU could not be started (' + e.message + ').');
    $('info').textContent = 'WebGPU could not be started: ' + e.message + ' — choose the Software picture instead.';
    return;
  }
  const g = instances.find((i) => i.gpuInfo);
  $('gpuinfo').textContent = g ? `WebGPU adapter: ${[g.gpuInfo.vendor, g.gpuInfo.architecture, g.gpuInfo.device, g.gpuInfo.description].filter(Boolean).join(' / ') || 'unnamed'}${g.gpuInfo.isFallbackAdapter ? ' (SOFTWARE FALLBACK)' : ' (hardware)'}` : '';
  $('info').textContent = current ? '' : 'Ready. Open a file or start the built-in test.';
  $('diffcanvas')?.parentElement.remove(); $('diff').textContent = ''; cmp.frames = 0; cmp.last = null;
  for (const i of instances) { Atomics.store(i.u32, (i.shared + S.LOCKSTEP) >> 2, comparing() ? 1 : 0); i.writePad(); if (current) { pipeCache.attach(i, current.name); i.boot(current.file, current.name); } }
  if (current) $('drop').style.display = 'none';
}
function load(file, name) {
  if (snapshotBusy) { notice('Wait for the snapshot to finish before opening a game.'); return; }
  current = { file, name };
  ubeAdv.setGame(name);
ubeAutoOcStart(name);
  ubeTunePick(name);
  setTimeout(() => ubeOfferResume(name), 8000);
  ubeCompatApply(name);
  if (!started) { started = true; start(); }   // first game: start the emulator now (it boots `current`)
  setTimeout(refreshSlots, 0);
  $('drop').style.display = 'none';
  $('info').textContent = 'Starting ' + name + '…';
  for (const i of instances) if (i.ready) { pipeCache.attach(i, name); i.boot(file, name); }
}
async function loadUrl(url) {
  const r = await fetch(url);
  if (!r.ok) { $('info').textContent = `Could not fetch ${url}`; return; }
  load(await r.blob(), url.split('/').pop());
}
$('file').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) load(f, f.name); e.target.value = ''; });
addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('drag'); });
addEventListener('dragleave', () => document.body.classList.remove('drag'));
addEventListener('drop', (e) => { e.preventDefault(); document.body.classList.remove('drag'); const f = e.dataTransfer.files[0]; if (f) load(f, f.name); });
for (const id of ['renderer']) $(id).addEventListener('change', start);
for (const id of ['cpu', 'dual', 'ir']) $(id).addEventListener('change', () => { if (current) load(current.file, current.name); });
$('uncap').addEventListener('change', () => { for (const i of instances) i.cmd('set speed ' + ($('uncap').checked ? 0 : 1)); });

// ---- Ube: graphics pipelines each game used, kept per game so the next session makes them ahead of time ----
// (no first-use stall while Safari compiles a pipeline). ?pipes=0 skips this, ?pipes=reset forgets every game's list.
const pipeCache = {
  db: null, game: null, list: [], seen: new Set(), timer: 0,
  open() {
    return (this.db ||= new Promise((res, rej) => {
      const r = indexedDB.open('ube-pipes', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('pipes');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
  },
  async get(key) { const db = await this.open(); return new Promise((res) => { const q = db.transaction('pipes').objectStore('pipes').get(key); q.onsuccess = () => res(q.result); q.onerror = () => res(null); }); },
  async put(key, v) { const db = await this.open(); return new Promise((res) => { const tx = db.transaction('pipes', 'readwrite'); tx.objectStore('pipes').put(v, key); tx.oncomplete = tx.onerror = () => res(); }); },
  async attach(inst, name) {
    const mode = new URLSearchParams(location.search).get('pipes');
    if (!inst.gpu || mode === '0' || ubeAdv.value('pipes') === false) return;
    try {
      if (mode === 'reset') { const db = await this.open(); db.transaction('pipes', 'readwrite').objectStore('pipes').clear(); }
      this.game = name; this.list = []; this.seen = new Set();
      const saved = (await this.get(name)) || [];
      for (const e of saved) { const k = e.join(':'); if (!this.seen.has(k)) { this.seen.add(k); this.list.push(e); } }
      const n = inst.gpu.warmPipelines(this.list);
      ubePipeStats.saved = this.list.length; ubePipeStats.queued = n;
      inst.gpu.onNewPipeline = (e) => {
        const k = e.join(':'); if (this.seen.has(k) || this.game !== name) return;
        this.seen.add(k); this.list.push(e);
        clearTimeout(this.timer); this.timer = setTimeout(() => this.put(name, this.list.slice(-4000)), 3000);
      };
    } catch (err) { log('pipeline cache: ' + err); }
  },
};
const ubePipeStats = { saved: 0, queued: 0 };

// ---- save states: Dolphin's own snapshots, kept in this browser's IndexedDB per game and slot ----
const saves = {
  db: null,
  open() {
    return (this.db ||= new Promise((res, rej) => {
      const r = indexedDB.open('gcw-saves', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('states');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
  },
  async op(mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => { const tx = db.transaction('states', mode); const r = fn(tx.objectStore('states')); tx.oncomplete = () => res(r?.result); tx.onerror = () => rej(tx.error); });
  },
  key(slot) { return `${current.name}|${current.file.size}|${slot}`; },
  async swap(key, next) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('states', 'readwrite');
      const store = tx.objectStore('states');
      const before = store.get(key);
      before.onsuccess = () => store.put(next, key);
      tx.oncomplete = () => resolve(before.result);
      tx.onabort = () => reject(tx.error || new Error('Browser storage cancelled the save.'));
    });
  },
};
const gameInstance = () => instances.find((i) => i.backend !== 'software') || instances[0];
const slotEvents = typeof BroadcastChannel === 'function' ? new BroadcastChannel('gcw-state-slots') : null;
slotEvents?.addEventListener('message', () => refreshSlots());
let refreshSlotGeneration = 0;
let deletionCandidate = null;
let selectedSlot = null;
async function refreshSlots() {
  const generation = ++refreshSlotGeneration;
  const on = !!(current && /\.(iso|gcm|rvz|gcz|ciso|wia|dol|elf)$/i.test(current.name));
  $('save').disabled = $('loadst').disabled = !on || snapshotBusy;
  const selection = $('slot').value, gameRecord = current;
  selectedSlot = null;
  $('delete-state').disabled = true;
  for (const o of $('slot').options) {
    const slot = o.value;
    let label = 'Slot ' + slot;
    if (on) {
      try {
        const key = saves.key(slot);
        const v = await saves.op('readonly', (st) => st.get(key));
        if (generation !== refreshSlotGeneration || gameRecord !== current) return;
        if (v) {
          const date = Number.isFinite(v.time) ? new Date(v.time).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '';
          if (date) label += ' · ' + date;
          if (slot === selection) selectedSlot = { slot, key, time: date, game: gameRecord.name, identity: slotIdentity(v) };
        } else label += ' · empty';
      } catch {}
    }
    if (generation !== refreshSlotGeneration || gameRecord !== current) return;
    o.textContent = label;
  }
  $('delete-state').disabled = !selectedSlot || snapshotBusy || !slotLockAvailable();
}
// Save/Load are serialized. Slots only point to immutable, flushed OPFS files.
const say = (t) => { $('info').textContent = t; notice(t); };
function setSnapshotBusy(on) {
  snapshotBusy = on;
  $('save').disabled = $('loadst').disabled = on;
  $('delete-state').disabled = on;
  $('slot').disabled = on;
  $('eject').disabled = on;
  if (!on) refreshSlots();
}
async function saveState(slotArg, quiet = false) {
  const i = gameInstance();
  if (!i?.ready || i.state() !== 2 || !current || snapshotBusy) return;
  const slot = typeof slotArg === 'string' ? slotArg : $('slot').value, key = saves.key(slot), game = current.name;
  const file = makeStateFile();
  const sayQ = quiet ? () => {} : say;
  setSnapshotBusy(true); sayQ(`Saving to slot ${slot}…`);
  let committed = false;
  try {
    await withStateSlot(key, async () => {
      const result = await i.diskState('save', file);
      const previous = await saves.swap(key, { file, size: result.size, time: Date.now(), game, version: STREAM_SLOT_VERSION });
      committed = true;
      if (previous?.version === STREAM_SLOT_VERSION && isStateFile(previous.file)) {
        try { await removeSlotFile(previous.file); } catch { /* the new save is already committed */ }
      }
      slotEvents?.postMessage('changed');
      sayQ(`Saved to slot ${slot} (${(result.size / 1048576).toFixed(1)} MB, kept in this browser).`);
    });
  } catch (e) {
    sayQ('Could not save: ' + e.message);
  } finally {
    if (!committed) i.removeDiskState(file);
    setSnapshotBusy(false);
  }
}
async function loadState(slotArg) {
  const i = gameInstance();
  if (!i?.ready || i.state() !== 2 || !current || snapshotBusy) return;
  const slot = typeof slotArg === 'string' ? slotArg : $('slot').value, key = saves.key(slot);
  setSnapshotBusy(true);
  try {
    await withStateSlot(key, async () => {
      const v = await saves.op('readonly', (st) => st.get(key));
      if (!v) { say(`Slot ${slot} is empty for this game.`); return; }
      say(`Loading slot ${slot}…`);
      if (v.version === STREAM_SLOT_VERSION && isStateFile(v.file)) {
        for (const inst of instances) await inst.diskState('load', v.file);
      } else if (v.data) {
        // Older releases stored Dolphin-format compressed bytes directly in IndexedDB.
        // Read them without migration. Loading those files needs the
        // legacy decoder's extra memory; use desktop Chrome for them if needed.
        for (const inst of instances) {
          await inst.fs('fswrite', '/loadstate.sav', v.data);
          inst.cmd('loadstate /loadstate.sav');
        }
      } else {
        throw new Error('This save format is not supported by the current build.');
      }
      say(`Loaded slot ${slot} (saved ${new Date(v.time).toLocaleString()}).`);
    });
  } catch (e) {
    say('Could not load: ' + e.message);
  } finally {
    setSnapshotBusy(false);
  }
}
function clearDeleteConfirmation() {
  deletionCandidate = null;
  $('delete-state-confirm').hidden = true;
  $('delete-state').hidden = false;
}
function deleteStatus(message) {
  $('delete-state-status').textContent = message;
  $('delete-state-status').hidden = !message;
}
$('settings-panel').addEventListener('close', () => {
  clearDeleteConfirmation();
  deleteStatus('');
});
$('delete-state').addEventListener('click', () => {
  if (!current || !selectedSlot || snapshotBusy || selectedSlot.key !== saves.key($('slot').value)) return;
  deletionCandidate = selectedSlot;
  const { game, slot, time } = deletionCandidate;
  $('delete-state-target').textContent = `${game}, slot ${slot}${time ? ' (' + time + ')' : ''}`;
  deleteStatus('');
  $('delete-state').hidden = true;
  $('delete-state-confirm').hidden = false;
  $('delete-state-cancel').focus();
});
$('delete-state-cancel').addEventListener('click', () => {
  clearDeleteConfirmation();
  $('delete-state').focus();
});
$('delete-state-submit').addEventListener('click', async () => {
  const selected = deletionCandidate;
  if (!selected || !current || snapshotBusy || !slotLockAvailable() || selected.key !== saves.key($('slot').value)) return;
  clearDeleteConfirmation();
  setSnapshotBusy(true);
  try {
    await withStateSlot(selected.key, async () => {
      const removed = await removeSlotRecord(await saves.open(), selected.key, selected.identity);
      if (!removed) {
        deleteStatus('This slot changed. Review the current save before trying again.');
        return;
      }
      slotEvents?.postMessage('changed');
      try {
        await removeSlotFile(removed.file);
        deleteStatus(`Deleted slot ${selected.slot}.`);
      } catch {
        // A file cleanup failure cannot leave a live pointer to a missing file.
        deleteStatus(`Deleted slot ${selected.slot}, but the browser could not reclaim its storage.`);
      }
    });
  } catch (e) {
    deleteStatus('Could not delete the save state: ' + e.message);
  } finally {
    setSnapshotBusy(false);
  }
});
$('save').addEventListener('click', () => saveState());


// ---- Ube auto-tune: the translator's unit size is tried per game while you play, and the fastest kept ----
// Each session with a game runs one variant (how many blocks go into one translated function: 4, 8, 16, 32);
// its average speed in gameplay (after the first 45 s, screen on) is recorded; once each variant has 90 s of
// gameplay the best one is used from then on. Nothing to do for the player; ?tune=off or an explicit jitoff
// setting turns it off. Results travel in the reports (field tune).
const UBE_TUNE_KEY = 'ube-tune1';
const UBE_TUNE_VARIANTS = [{ id: 'r4', add: 0 }, { id: 'r8', add: 1024 }, { id: 'r16', add: 2048 }, { id: 'r32', add: 3072 }];
const ubeTune = { game: null, variant: null, t0: 0, sum: 0, n: 0, saveT: 0 };
function ubeTuneAll() { try { return JSON.parse(localStorage.getItem(UBE_TUNE_KEY) || '{}'); } catch { return {}; } }
function ubeTuneSave(all) { try { localStorage.setItem(UBE_TUNE_KEY, JSON.stringify(all)); } catch {} }
function ubeTuneActive() { return params.get('tune') === 'on' && !params.has('lab') && ubeParam('jitoff') == null; }   // opt-in (?tune=on): 4-block units measured fastest in Safari's engine
function ubeTunePick(name) {
  ubeTuneFlush();
  ubeTune.game = name; ubeTune.variant = null; ubeTune.sum = 0; ubeTune.n = 0; ubeTune.t0 = performance.now();
  if (!ubeTuneActive()) return;
  const g = ubeTuneAll()[name] || {};
  const untested = UBE_TUNE_VARIANTS.find((v) => !(g[v.id]?.n >= 90));
  if (untested) ubeTune.variant = untested;
  else ubeTune.variant = UBE_TUNE_VARIANTS.reduce((a, v) => (g[v.id].sum / g[v.id].n > g[a.id].sum / g[a.id].n ? v : a), UBE_TUNE_VARIANTS[0]);
  ubeTune.explore = !!untested;
}
function ubeTuneJit(j) { return ubeTune.variant ? (j & ~3072) | ubeTune.variant.add : j; }
function ubeTuneSample(s) {
  if (!ubeTune.variant || !ubeTune.explore || s.state !== 'running' || document.visibilityState !== 'visible') return;
  if (performance.now() - ubeTune.t0 < 45000 || !s.fps) return;
  ubeTune.sum += s.speed; ubeTune.n++;
  if (++ubeTune.saveT >= 15) ubeTuneFlush();
}
function ubeTuneFlush() {
  ubeTune.saveT = 0;
  if (!ubeTune.variant || !ubeTune.n || !ubeTune.game) return;
  const all = ubeTuneAll(), g = (all[ubeTune.game] ||= {}), v = (g[ubeTune.variant.id] ||= { sum: 0, n: 0 });
  v.sum += ubeTune.sum; v.n += ubeTune.n; ubeTune.sum = 0; ubeTune.n = 0;
  ubeTuneSave(all);
}
addEventListener('pagehide', ubeTuneFlush);
function ubeTuneReport() {
  const g = ubeTune.game ? ubeTuneAll()[ubeTune.game] : null;
  return { using: ubeTune.variant?.id || null, exploring: !!ubeTune.explore, results: g ? Object.fromEntries(Object.entries(g).map(([k, v]) => [k, { avg: Math.round(v.sum / v.n), secs: v.n }])) : null };
}


// ---- Ube automatic CPU clock ----
// When a game can't keep full speed, the emulated GameCube CPU is clocked lower for that game on its next start
// (Dolphin's CPU clock override; players on Android commonly run 50-80%). Many games never use the whole CPU,
// so they keep their frame rate and the emulator catches up. After a session with 60 s or more of gameplay:
// average speed under 85% lowers the clock by 15-30 points (not below 50%); a game that ran at full speed at a
// lowered clock keeps it. An explicit CPU clock in the Advanced menu (or ?oc=) wins; the menu can turn this off.
const UBE_AUTOOC_KEY = 'ube-autooc1';
const ubeAutoOcRun = { game: null, sum: 0, n: 0, t0: 0, oc: 100 };
function ubeAutoOcAll() { try { return JSON.parse(localStorage.getItem(UBE_AUTOOC_KEY) || '{}'); } catch { return {}; } }
function ubeAutoOcOn() { return ubeAdv.value('autoclock') !== false && !params.has('lab'); }
function ubeAutoOc() { if (!ubeAutoOcOn() || !current) return 100; return ubeAutoOcAll()[current.name]?.oc ?? 100; }
function ubeAutoOcStart(name) { ubeAutoOcEnd(); Object.assign(ubeAutoOcRun, { game: name, sum: 0, n: 0, t0: performance.now(), oc: ubeAutoOcAll()[name]?.oc ?? 100 }); }
function ubeAutoOcSample(s) {
  if (!ubeAutoOcRun.game || s.state !== 'running' || !s.fps || document.visibilityState !== 'visible') return;
  if (performance.now() - ubeAutoOcRun.t0 < 30000) return;
  ubeAutoOcRun.sum += Math.min(s.speed, 110); ubeAutoOcRun.n++;
  if (ubeAutoOcRun.n % 20 === 0) ubeAutoOcEnd(true);
}
function ubeAutoOcEnd(keep = false) {
  const r = ubeAutoOcRun;
  if (!r.game || r.n < 60 || !ubeAutoOcOn()) return;
  const avg = r.sum / r.n, all = ubeAutoOcAll(), e = (all[r.game] ||= { oc: 100 });
  e.lastAvg = Math.round(avg); e.at = Date.now();
  if (avg < 85 && r.oc > 50) e.next = Math.max(50, r.oc - (avg < 50 ? 30 : avg < 70 ? 20 : 15));   // bigger steps when far behind
  else delete e.next;
  if (!keep && e.next) { e.oc = e.next; delete e.next; }
  try { localStorage.setItem(UBE_AUTOOC_KEY, JSON.stringify(all)); } catch {}
  if (!keep) r.game = null;
}
addEventListener('pagehide', () => ubeAutoOcEnd());
function ubeAutoOcReport() { return { using: ubeOc(), saved: current ? ubeAutoOcAll()[current.name] || null : null }; }

// ---- Ube: autosave and crash recovery ----
// A phone can kill the tab (memory, a call, backgrounding) without warning. The game is saved to a hidden "auto"
// slot when the page is hidden and every few minutes while playing (Advanced menu: autosave). If the last visit
// ended without a clean exit, the next start of that game offers to resume from the autosave.
const ubeAuto = { last: 0, lastRun: 0 };
function ubeAutosaveOn() { return ubeAdv.value('autosave') !== false && !params.has('lab'); }
async function ubeAutosave(reason) {
  if (!ubeAutosaveOn() || !current || snapshotBusy) return;
  const i = gameInstance(); if (!i?.ready || i.state() !== 2) return;
  const t0 = performance.now();
  await saveState('auto', true);
  ubeAuto.last = Date.now(); ubeAuto.ms = Math.round(performance.now() - t0); ubeAuto.reason = reason;
}
document.addEventListener('visibilitychange', () => { if (document.hidden) ubeAutosave('hidden'); });
setInterval(() => {
  const i = gameInstance();
  if (i?.ready && i.state() === 2 && document.visibilityState === 'visible') ubeAuto.lastRun += 15;
  const every = (ubeAdv.value('autosaveMin') ?? 5) * 60;
  if (ubeAuto.lastRun >= every) { ubeAuto.lastRun = 0; ubeAutosave('timer'); }
}, 15000);
const ubeCrashed = (() => { try { const l = JSON.parse(localStorage.getItem('gcw-last') || 'null'); return l && !l.clean && l.game ? l : null; } catch { return null; } })();
async function ubeOfferResume(name) {
  if (!ubeCrashed || ubeCrashed.game !== name || !ubeAutosaveOn()) return;
  let v = null; try { v = await saves.op('readonly', (st) => st.get(saves.key('auto'))); } catch {}
  if (!v) return;
  const b = document.createElement('button');
  const mins = Math.max(1, Math.round((Date.now() - v.time) / 60000));
  b.textContent = `Ube closed unexpectedly. Resume from ${mins} min ago`;
  b.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom) + 90px);z-index:9999;padding:12px 16px;border-radius:14px;font:600 15px system-ui;background:#7c4dff;color:#fff;border:0;box-shadow:0 8px 30px #0008;max-width:90vw';
  b.onclick = () => { b.remove(); loadState('auto'); };
  document.body.appendChild(b); setTimeout(() => b.remove(), 30000);
}

$('loadst').addEventListener('click', () => loadState());
$('slot').addEventListener('change', () => { clearDeleteConfirmation(); refreshSlots(); });
addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
  const saving = e.code === 'F5';
  if (!saving && e.code !== 'F7') return;
  const inSettings = $('settings-panel').open;
  if (!inSettings && !current) return;
  // A blocked quick save must not fall through to the browser's page reload.
  e.preventDefault();
  const button = $(saving ? 'save' : 'loadst');
  if (!inSettings && !button.disabled && !e.repeat) (saving ? saveState : loadState)();
});

const STATE = { 0: 'stopped', 1: 'paused', 2: 'running', 3: 'stopping', 4: 'starting', 100: 'no game' };
let lastStats = 0;
// Speed is measured here, not taken from Dolphin's own counters: emulated seconds that passed per
// real second (100% = a real GameCube), and pictures actually put on the page per second.
function measure(i, now) {
  const emu = new DataView(i.heap).getFloat64(i.shared + S.EMU_SECONDS, true);
  const m = i.meas;
  if (m && emu >= m.emu && now > m.t) {
    const dt = (now - m.t) / 1000;
    i.speed = (emu - m.emu) / dt; i.fps = (i.shown() - m.frames) / dt;
    i.speedAvg = i.speedAvg == null ? i.speed : i.speedAvg * 0.8 + i.speed * 0.2;
  }
  i.meas = { emu, t: now, frames: i.shown() };
}
// If WebGPU starts but never shows a picture (some phones and older GPUs), switch to the software
// renderer, which works everywhere, and say so on the game screen.
let fellBack = false, gpuRunningSince = 0;
function notice(text) {
  let n = $('notice');
  if (!n) { n = document.createElement('div'); n.id = 'notice'; $('stage').appendChild(n); }
  n.textContent = text; n.classList.remove('gone'); clearTimeout(n.timer);
  n.timer = setTimeout(() => n.classList.add('gone'), 12000);
}
function fallBack(why) {
  if (fellBack || snapshotBusy) return;
  fellBack = true;
  log('Switching to the software renderer: ' + why);
  track('renderer_fallback', { reason: why });
  notice(why + ' Switched to the software renderer — slower, but it works on this device.');
  $('renderer').value = 'software';
  return start();
}
window.gcwNotice = notice;
$('eject').addEventListener('click', async () => {
  if (snapshotBusy) return;
  const button = $('eject');
  button.disabled = true;
  try {
    const errors = (await Promise.all(instances.map(i => i.stopAndFlush()))).filter(Boolean);
    if (errors.length) throw new Error(errors.join('; '));
    location.reload();
  } catch (error) {
    notice('Could not finish saving before going back: ' + error.message);
    button.disabled = false;
  }
});
function watchGpu(now) {
  const g = instances.find((i) => i.backend === 'webgpu' && i.gpu);
  if (!g || fellBack || g.state() !== 2) { gpuRunningSince = 0; return; }
  gpuRunningSince ||= now;
  const st = g.gpu.stats;
  if (now - gpuRunningSince > 7000 && !st.frames) fallBack(st.errors ? 'The graphics card reported errors and showed no picture.' : 'WebGPU showed no picture.');
}
let sampledFor = null, runningSince = 0;
function sampleSpeed(now) {   // one 'game_running' event per game, after 20 s of play
  const j = instances.find((i) => i.ready && i.state() === 2);
  if (!j || !current) { runningSince = 0; return; }
  runningSince ||= now;
  if (sampledFor === current || now - runningSince < 20000) return;
  sampledFor = current;
  const g = instances.find((i) => i.gpuInfo);
  track('game_running', { speed_pct: Math.round((j.speedAvg || 0) * 100), fps: Math.round(j.fps || 0), renderer: $('renderer').value,
    cpu: $('cpu').value, jitoff: params.has('jitoff') ? params.get('jitoff') : defaultJitOff(), memory_mib: j.heap.byteLength / 1048576,
    gpu_vendor: g?.gpuInfo?.vendor || '', gpu_architecture: g?.gpuInfo?.architecture || '', touch: matchMedia('(pointer:coarse)').matches });
}
function tick(now) {
  requestAnimationFrame(tick);
  sampleSpeed(now);
  watchGpu(now);
  for (const i of instances) {
    if (!i.ready) continue;
    if (i.backend === 'software') i.drawSoftware();
    else if (i.gpu) i.gpu.frame();
  }
  if (now - lastStats > 500) {
    lastStats = now;
    const parts = [];
    for (const i of instances) {
      if (!i.ready) continue;
      const st = i.state();
      measure(i, now);
      if (st === 2 && $('info').textContent.startsWith('Starting')) $('info').textContent = 'Running ' + (current?.name || '');
      parts.push(st === 2 ? `${instances.length > 1 ? i.label + ': ' : ''}<b>${(i.fps || 0).toFixed(1)}</b> fps · <b>${((i.speed || 0) * 100).toFixed(0)}%</b> speed` : STATE[st] || '');
    }
    $('stats').innerHTML = parts.join(' &nbsp;|&nbsp; ') || 'loading';
    const j = instances.find((i) => i.ready);
    if (j && $('cpu').value === '6') {
      const r = (o) => Atomics.load(j.u32, (j.shared + o) >> 2);
      const inl = r(S.JIT_INLINE), fb = r(S.JIT_FALLBACK);
      $('jitinfo').textContent = `Translator: ${r(S.JIT_BLOCKS)} hot blocks in ${r(S.JIT_MODULES)} WebAssembly modules; ${inl} instructions translated, ${fb} left to the interpreter (${inl + fb ? (100 * inl / (inl + fb)).toFixed(0) : 0}% translated)`;
    } else $('jitinfo').textContent = '';
  }
}
requestAnimationFrame(tick);

// URL switches: ?renderer=software|webgpu|compare, ?cpu=0|5|6, ?demo, ?bench, ?uncap, ?dual, ?ir=N
if (params.has('safe')) $('renderer').value = 'software';   // safe mode after a crash: no WebGPU
if (params.has('renderer')) $('renderer').value = params.get('renderer');
if (params.has('cpu')) $('cpu').value = params.get('cpu');
if (params.has('ir')) $('ir').value = params.get('ir');
if (params.has('uncap')) $('uncap').checked = true;
if (params.has('dual')) $('dual').checked = params.get('dual') !== '0';  // on by default; ?dual=0 turns it off
// Crash breadcrumbs: a phone that runs out of memory kills the tab without any error we could catch.
// Every 2 s the page saves a short report; a clean exit marks it closed. If the next visit finds an
// unclosed report, the intro offers to copy it and to try safe mode.
function crashReport() {
  const g = instances.find((i) => i.gpu), j = instances.find((i) => i.ready);
  const r = (o) => j ? Atomics.load(j.u32, (j.shared + o) >> 2) : 0;
  return {
    time: Date.now(), clean: false, query: location.search, jitoff: ubeJitOff(), game: current?.name || '', renderer: $('renderer').value, cpu: $('cpu').value,
    memMiB: j ? j.heap.byteLength / 1048576 : 0, stats: $('stats').textContent, info: $('info').textContent,
    gpu: g ? JSON.stringify(g.gpu.stats) + ' ' + JSON.stringify(g.gpuInfo || {}) : '',
    jit: j ? `${r(S.JIT_BLOCKS)} blocks, ${r(S.JIT_MODULES)} modules` : '',
    ua: navigator.userAgent, screen: `${screen.width}x${screen.height}@${devicePixelRatio}`,
    deviceMemory: navigator.deviceMemory || '', log: logEl.textContent.slice(-2500),
  };
}
function saveReport() { if (current) try { localStorage.setItem('gcw-last', JSON.stringify(crashReport())); } catch { /* full or blocked */ } }
setInterval(saveReport, 2000);
window.saveReport = saveReport;
addEventListener('pagehide', () => { try { const l = JSON.parse(localStorage.getItem('gcw-last') || 'null'); if (l) { l.clean = true; localStorage.setItem('gcw-last', JSON.stringify(l)); } } catch { /* ignore */ } });

// Ube change: Dolphin settings written as a game INI before boot. ?oc=75 runs the emulated CPU at 75% clock (less
// work per emulated second; many games tolerate it), the standard speed-up for Dolphin on phones.
// Ube Lab (web/lab.js) sets test settings here; otherwise they come from the address (?oc=…, ?jitoff=…).
const ubeOc = () => (ubeParam('oc') != null ? Number(ubeParam('oc')) : ubeAdv.value('oc') ?? ubeAutoOc());
const ubeJitOff = () => (ubeParam('jitoff') != null ? Number(ubeParam('jitoff')) : ubeTuneJit(ubeAdv.jitoff(defaultJitOff())));
function ubeGameIni() {
  const lines = [];
  const oc = ubeOc();
  if (oc >= 10 && oc <= 400 && oc !== 100) lines.push('[Core]', 'OverclockEnable = True', `Overclock = ${(oc / 100).toFixed(2)}`);
  lines.push(...ubeAdv.ini());   // the Advanced menu's settings (web/advanced.js)
  const extra = ubeParam('ini');   // Ube Lab: raw INI lines, '|' between lines, e.g. [Video_Hacks]|EFBAccessEnable = False
  if (extra) lines.push(...extra.split('|'));
  if (ubeCompatIni) lines.push(...ubeCompatIni.split('|'));   // the compatibility fallback's current setting
  return lines.length ? lines.join('\n') + '\n' : '';
}
// Ube change: where the time goes, for reports. Each second: how much of the page's main thread the WebGPU replay
// used, the longest gap between animation frames (a stall on the main thread), and the core's speed then.
let ubeLoad = 'measuring', ubeBusy0 = 0, ubeT0 = performance.now(), ubeGap = 0, ubeLastRaf = 0;
const ubeHist = [], ubeSamples = [];
// Ube change: a profiler. The core marks what its CPU thread and its graphics thread are doing in two shared words
// (PH_CPU, PH_GPU); a small worker reads them about 2000 times a second, and each second's sample keeps the share
// of time per phase. CPU: 0 finding code, 1 running translated code, 2 translating, 3 waiting for the graphics thread,
// 5 slow memory/IO, 6 graphics FIFO hand-over, 7 interpreter, 8 compiling. Graphics: 0 idle, 1 drawing, 2 texture
// upload, 3 waiting for the page to take commands, 4 waiting for the page to show frames.
let ubeJit0 = null, ubeDisc0 = null;   // jit sample: dispatches/s, interpreter calls/s, chain stat 0/s, chain stat 1/s, blocks, modules, fallbacks
const ubeProf = { worker: null, heap: null, cpu: null, gpu: null };
function ubeProfile(i) {
  // Ube: on for every run now, but it only samples 4 s out of every 20 (?prof: always), so it does not keep a thread busy
  const always = params.has('lab') || params.has('prof');
  if (!i?.ready || ubeProf.heap === i.heap) return;
  ubeProf.worker?.terminate(); ubeProf.heap = i.heap;
  const src = `onmessage = (e) => { const u = new Uint32Array(e.data.buf), c = (e.data.off + ${S.PH_CPU}) >> 2, g = (e.data.off + ${S.PH_GPU}) >> 2;
    const z = new Int32Array(new SharedArrayBuffer(4)); let hc = new Array(10).fill(0), hg = new Array(6).fill(0), n = 0, t = performance.now();
    for (;;) { if (!${always ? 'true' : 'false'} && ((performance.now() / 1000) | 0) % 20 >= 4) { Atomics.wait(z, 0, 0, 250); if (n) { postMessage({ hc: hc.map((x) => Math.round(100 * x / n)), hg: hg.map((x) => Math.round(100 * x / n)) }); hc.fill(0); hg.fill(0); n = 0; } t = performance.now(); continue; }
      Atomics.wait(z, 0, 0, 0.5); hc[Math.min(9, u[c])]++; hg[Math.min(5, u[g])]++; n++;
      const now = performance.now(); if (now - t >= 1000) { postMessage({ hc: hc.map((x) => Math.round(100 * x / n)), hg: hg.map((x) => Math.round(100 * x / n)) }); hc.fill(0); hg.fill(0); n = 0; t = now; } } };`;
  ubeProf.worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  ubeProf.worker.onmessage = (e) => { ubeProf.cpu = e.data.hc.join(','); ubeProf.gpu = e.data.hg.join(','); };
  ubeProf.worker.postMessage({ buf: i.heap, off: i.shared });
}
// Ube change: reports go to this site's own Worker (/__ube/report, stored in the owner's Cloudflare D1), every 30 s
// while a game runs and when Ube Lab asks; nothing goes anywhere else. ?noreport turns it off.
const ubeRun = Math.random().toString(36).slice(2, 10);
let ubeSampleSent = 0;
function ubeConfig() {
  return { renderer: $('renderer').value, cpu: $('cpu').value, dual: $('dual').checked ? 1 : 0, ir: $('ir').value, uncap: $('uncap').checked ? 1 : 0,
    oc: ubeOc(), jitoff: ubeJitOff(), ini: ubeParam('ini'), tune: ubeParam('tune'), core: ubeCore(), sound: params.get('sound') !== '0' ? 1 : 0, cores: navigator.hardwareConcurrency, cpu: $("cpu").value };
}
// which core build is running (the service worker's cache name), and memory as far as the browser tells
let ubeEngine = null;
caches?.keys?.().then((ks) => { ubeEngine = ks.find((k) => k.startsWith('ube-engine')) || null; }).catch(() => {});
function ubeMemInfo() {
  const i0 = instances[0], m = performance.memory;
  return { wasm: i0?.heap?.byteLength || null, js: m ? Math.round(m.usedJSHeapSize / 1048576) : null, dev: navigator.deviceMemory || null };
}
window.ubeReport = (kind, extra = {}) => {
  if (params.has('noreport')) return Promise.resolve();
  const i0 = instances[0];
  const body = { run: ubeRun, kind, time: new Date().toISOString(), ua: navigator.userAgent, game: current?.name || null, config: ubeConfig(),
    gpu: instances.find((i) => i.gpu)?.gpu?.stats || null, pipes: ubePipeStats, auto: ubeAuto, tune: ubeTuneReport(), clock: ubeAutoOcReport(), engine: ubeEngine, mem: ubeMemInfo(), sound: audioStatus(), state: i0?.ready ? STATE[i0.state()] : 'loading',
    samples: ubeSamples.slice(ubeSampleSent), log: ubeLogQueue.splice(0).join('\n').slice(-20000), ...extra };
  ubeSampleSent = ubeSamples.length;
  const data = JSON.stringify(body);
  // keepalive only when the page is going away (Safari caps keepalive bodies); a failed send is noted in the log
  return fetch('/__ube/report', { method: 'POST', body: data, keepalive: kind === 'leave' && data.length < 60000, headers: { 'content-type': 'application/json' } })
    .then((r) => { if (!r.ok) log(`[ube] report not stored (${r.status})`); }).catch((e) => log('[ube] report not sent: ' + e.message));
};
setInterval(() => { if (current && instances[0]?.ready) window.ubeReport('periodic'); }, 30000);
addEventListener('pagehide', () => { if (current) window.ubeReport('leave'); });
(function raf(t) { if (ubeLastRaf) ubeGap = Math.max(ubeGap, t - ubeLastRaf); ubeLastRaf = t; requestAnimationFrame(raf); })(performance.now());
setInterval(() => {
  const g = instances.find((i) => i.gpu), now = performance.now(), busy = g?.gpu?.stats?.busyMs || 0;
  const i0 = instances[0];
  ubeProfile(i0);
  const u = i0?.ready ? new Uint32Array(i0.heap) : null, sh = i0 ? i0.shared >> 2 : 0;
  // translator counters per second: dispatches from C++ (block returns), interpreter calls, chain hits/attempts
  let jit = null;
  if (u) {
    const cur = [u[sh + ((S.JIT_CNT + 12) >> 2)], u[sh + ((S.JIT_CNT + 8) >> 2)], u[sh + (S.CHAIN_STATS >> 2)], u[sh + ((S.CHAIN_STATS + 4) >> 2)],
      u[sh + (S.JIT_BLOCKS >> 2)], u[sh + (S.JIT_MODULES >> 2)], u[sh + (S.JIT_FALLBACK >> 2)]];
    if (ubeJit0 && ubeJit0.heap === i0.heap) jit = cur.map((v, k) => (k < 4 ? (v - ubeJit0.v[k]) >>> 0 : v)).join(',');
    ubeJit0 = { heap: i0.heap, v: cur };
  }
  const hb = i0?.hb, d = hb?.d;
  const disc = hb ? { age: Math.round(now - hb.t), reads: d ? d.reads - (ubeDisc0?.reads || 0) : null, mb: d ? Math.round((d.bytes - (ubeDisc0?.bytes || 0)) / 1e5) / 10 : null, maxMs: d?.maxMs ?? null, busyMs: d?.busyMs ?? null } : null;
  if (d) ubeDisc0 = { reads: d.reads, bytes: d.bytes };
  const sample = { disc, jit, cpu: ubeProf.cpu, gpu: ubeProf.gpu,
    behind: u ? u[sh + (S.FRAMES_SENT >> 2)] - u[sh + (S.FRAMES_DONE >> 2)] : null, ring: u ? u[sh + (S.CMD_W >> 2)] !== u[sh + (S.CMD_R >> 2)] ? 1 : 0 : null,
    busy: Math.round(100 * (busy - ubeBusy0) / (now - ubeT0)), gap: Math.round(ubeGap), speed: Math.round((i0?.speed || 0) * 100),
    fps: Math.round(i0?.fps || 0), state: i0?.ready ? STATE[i0.state()] : 'loading' };
  ubeSamples.push(sample); if (ubeSamples.length > 600) ubeSamples.shift();
  ubeTuneSample(sample);
  ubeAutoOcSample(sample);
  ubeHist.push(`${sample.busy}%/${sample.gap}ms/${sample.speed}%`);
  if (ubeHist.length > 10) ubeHist.shift();
  ubeLoad = 'replay busy / longest frame gap / speed, last 10 s: ' + ubeHist.join(' ') + ` | jitoff ${ubeJitOff()}, oc ${ubeOc()}, dual ${$("dual").checked ? 1 : 0}, cores ${navigator.hardwareConcurrency}`;
  ubeBusy0 = busy; ubeT0 = now; ubeGap = 0;
  ubeWatch(i0, sample);
  ubeStallProbe(i0, sample);
}, 1000);
// Ube change: when a running game shows no new pictures for 10 s (stuck behind a black screen or a still frame),
// ask Ube's core for a snapshot (program counter, disc drive and interrupt state, scheduled events) a few times;
// it lands in the log and so in the next report.
let ubeNoPic = 0, ubeProbes = 0;
function ubeStallProbe(i, sample) {
  if (!i?.ready || sample.state !== 'running' || ubeCore() !== 'next') { ubeNoPic = 0; return; }
  if (sample.fps > 0) { ubeNoPic = 0; ubeProbes = 0; return; }
  if (++ubeNoPic >= 10 && ubeNoPic % 10 === 0 && ubeProbes < 4) { ubeProbes++; i.cmd('debug'); }
  if (ubeNoPic === 45) ubeCompatStep();
}
// Ube change: automatic compatibility fallback. A game that sits on a black screen for 45 s gets a Reopen bar;
// reopened, it runs with the next setting on a short list, and a setting that works is remembered for that game.
// Steps: Dolphin's dual-core mode forced on, then forced off. (Ube's engine runs the graphics side on its own
// thread in dual-core mode, which is its well-tested path; a few Dolphin game settings switch it off.)
// What happened is reported. ?compat=0 turns it off; ?compat=reset forgets what was learned.
const UBE_COMPAT_KEY = 'ube-compat3';
const UBE_COMPAT_STEPS = [
  { id: 'dual-on', ini: '[Core]|CPUThread = True' },
  { id: 'dual-off', ini: '[Core]|CPUThread = False' },
];
try { localStorage.removeItem('ube-compat'); localStorage.removeItem('ube-compat2'); } catch {}   // earlier versions' retries
function ubeCompatGet() { try { return JSON.parse(localStorage.getItem(UBE_COMPAT_KEY) || '{}'); } catch { return {}; } }
function ubeCompatSet(m) { try { localStorage.setItem(UBE_COMPAT_KEY, JSON.stringify(m)); } catch {} }
if (params.get('compat') === 'reset') ubeCompatSet({});
let ubeCompatTrial = null, ubeCompatIni = '';
function ubeCompatApply(name) {
  ubeCompatTrial = null; ubeCompatIni = '';
  if (params.get('compat') === '0' || params.has('ini')) return;
  const e = ubeCompatGet()[name], s = e && UBE_COMPAT_STEPS[e.step];
  if (!s || e.state === 'failed') return;
  ubeCompatIni = s.ini;
  if (e.state === 'trying') { ubeCompatTrial = name; notice?.('Trying ' + name + ' with a different setting (' + s.id + ').'); }
}
function ubeCompatBar(text) {
  document.getElementById('ubecompat')?.remove();
  const box = document.createElement('div');
  box.id = 'ubecompat';
  box.style.cssText = 'position:fixed;z-index:300;left:12px;right:12px;top:max(12px,env(safe-area-inset-top));padding:12px 14px;border-radius:14px;'
    + 'background:#120d19f0;color:#efeaff;font:14px/1.4 system-ui;box-shadow:0 8px 24px #0009;display:flex;gap:10px;align-items:center';
  box.innerHTML = '<span style="flex:1"></span><button style="padding:8px 14px;border-radius:999px;border:0;background:#7c6cf0;color:#fff;font:600 14px system-ui">Reopen</button>';
  box.querySelector('span').textContent = text;
  box.querySelector('button').onclick = () => location.reload();   // a second boot in one page runs out of memory
  document.body.appendChild(box);
}
function ubeCompatStep() {
  if (!current || params.get('compat') === '0' || params.has('lab') || params.has('ini')) return;
  const m = ubeCompatGet(), name = current.name, e = m[name];
  $('ubefreeze')?.remove();
  if (!e || (e.state === 'trying' && e.step + 1 < UBE_COMPAT_STEPS.length) || e.state === 'works') {
    const step = !e ? 0 : e.state === 'works' ? 0 : e.step + 1;
    if (e?.state === 'works' && e.step === 0 && UBE_COMPAT_STEPS.length > 1) { m[name] = { step: 1, state: 'trying', at: Date.now() }; }
    else m[name] = { step, state: 'trying', at: Date.now() };
    ubeCompatSet(m);
    window.ubeReport?.('compat-retry');
    ubeCompatBar('This game got stuck. Tap Reopen, then open the game again: Ube will try it with a different setting.');
  } else if (e.state === 'trying') {
    m[name] = { ...e, state: 'failed' }; ubeCompatSet(m);
    window.ubeReport?.('compat-failed');
  }
}
// a retry that keeps drawing for 90 s counts as working
let ubeCompatGood = 0;
setInterval(() => {
  if (!ubeCompatTrial || current?.name !== ubeCompatTrial) return;
  const fps = parseFloat($('stats').textContent) || 0;
  if (fps > 0 && ++ubeCompatGood >= 90) {
    const m = ubeCompatGet(); if (m[ubeCompatTrial]) { m[ubeCompatTrial].state = 'works'; ubeCompatSet(m); }
    window.ubeReport?.('compat-works'); ubeCompatTrial = null;
  }
}, 1000);
// Ube change: freeze watchdog. If a running game makes no progress for 10 s while the page is on screen, say so
// and offer a one-tap restart (the profiler showed such freezes never recover by themselves); a report is sent.
let ubeStuck = 0, ubeRan = false;
function ubeWatch(i, sample) {
  if (!i?.ready || sample.state !== 'running' || document.visibilityState !== 'visible' || params.has('lab')) { ubeStuck = 0; return; }
  if (sample.speed > 1) { ubeRan = true; ubeStuck = 0; $('ubefreeze')?.remove(); return; }
  if (!ubeRan || ++ubeStuck !== 10) return;
  window.ubeReport?.('freeze');
  const box = document.createElement('div');
  box.id = 'ubefreeze';
  box.style.cssText = 'position:fixed;z-index:300;left:12px;right:12px;top:max(12px,env(safe-area-inset-top));padding:12px 14px;border-radius:14px;'
    + 'background:#120d19f0;color:#efeaff;font:14px/1.4 system-ui;box-shadow:0 8px 24px #0009;display:flex;gap:10px;align-items:center';
  box.innerHTML = '<span style="flex:1">The game stopped responding.</span>'
    + '<button style="padding:8px 14px;border-radius:999px;border:0;background:#7c6cf0;color:#fff;font:600 14px system-ui">Restart game</button>';
  box.querySelector('button').onclick = () => { box.remove(); ubeStuck = 0; ubeRan = false; if (current) load(current.file, current.name); };
  document.body.appendChild(box);
}
// Everything useful for a bug report, copied in one tap (phones have no developer console).
$('diagbtn').addEventListener('click', async () => {
  const g = instances.find((i) => i.gpuInfo), gs = g?.gpu?.stats || {};
  let adapter = 'none';
  try { const a = await navigator.gpu?.requestAdapter(); adapter = a ? JSON.stringify(a.info || {}) : 'no adapter'; } catch (e) { adapter = 'error: ' + e.message; }
  const text = [
    'Ube diagnostics ' + new Date().toISOString(),
    'Browser: ' + navigator.userAgent,
    'Screen: ' + screen.width + 'x' + screen.height + ' @' + devicePixelRatio + ', touch: ' + matchMedia('(pointer:coarse)').matches,
    'WebGPU: ' + (navigator.gpu ? 'present' : 'missing') + ', adapter: ' + adapter + ', crossOriginIsolated: ' + self.crossOriginIsolated,
    'Renderer: ' + $('renderer').value + ', CPU: ' + $('cpu').value + ', game: ' + (current?.name || 'none'),
    'GPU stats: ' + JSON.stringify(gs),
    'Speed: ' + $('stats').textContent + ' | ' + $('info').textContent,
    'Sound (Ube): ' + JSON.stringify(audioStatus()),
    'Load (Ube): ' + ubeLoad,
    '--- log ---', logEl.textContent.slice(-6000),
  ].join('\n');
  try { await navigator.clipboard.writeText(text); $('diagbtn').textContent = '✓ Copied'; }
  catch { const w = open('', '_blank'); if (w) { w.document.body.innerText = text; } }
  setTimeout(() => { $('diagbtn').textContent = '📋 Copy diagnostics'; }, 2500);
});
// Testing aid on a local server only: ?autoload=<path> starts a game, ?report=<tag> sends status and log
// to the dev server every second (tools/serve.py stores it under _t/), for browsers without a console.
if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
  if (params.has('report')) setInterval(() => fetch('/safari-' + params.get('report') + '.txt', { method: 'PUT',
    body: `t=${(performance.now() / 1000).toFixed(0)}s\nstats: ${$('stats').textContent}\njit: ${$('jitinfo').textContent}\ninfo: ${$('info').textContent}\n--- log ---\n${logEl.textContent.slice(-6000)}` }).catch(() => {}), 1000);
  if (params.has('autoload')) setTimeout(() => loadUrl(params.get('autoload')), 500);
}
window.gcw = { instances, S, load, loadUrl, cmp, setTouch, fallBack };   // for debugging from the console
// The console screen is the only way in: the emulator (and its memory) starts when a game is loaded,
// so phones never hold both the 3D scene and the emulator.
let started = false;

// Ube: Advanced settings menu (hacks and toggles) in the Settings panel
mountAdvanced($('adv'));
ubeAdv.setChainDefault(!(defaultJitOff() & 2));
ubeAdv.onRestart(() => { if (current) load(current.file, current.name); });
if (ubeChainCrash) setTimeout(() => window.ubeReport?.('chain-crash', { last: ubeChainCrash }), 3000);
window.ubeAutosave = ubeAutosave;   // for the automated tests
