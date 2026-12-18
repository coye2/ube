// Ube's game screen: runs the Dolphin core (wasm-dolphin) with Ube's own controls, readout and pause menu.
import * as S from './store.js';
import { I, esc, toast, sheet, switchHtml } from './ui.js';
import { TouchController } from './controls.js';
import { profileEditor } from './library-profile.js';
import { EmulatorHost } from '../src/core-host.js';
import { AudioController } from '../src/audio.js';
import { inputStateFromPressed, readGamepadInput, selectPreferredGamepad } from '../src/input.js';
import { lookupGameProfile } from './game-profiles.js';
import { Logger, r1 } from './logger.js';

const $ = (q) => document.querySelector(q);
const params = new URLSearchParams(location.search);
const game = S.getGame(params.get('g'));
const settings = S.getSettings();
const canvas = $('#screen');
const overlay = $('#startOverlay');
const startBtn = $('#startBtn');
const note = $('#startNote');
// Master logger: everything needed to debug a session, saved as it goes (see logger.js).
const L = new Logger({
  app: 'Ube 2.0.2', engine: 'Remenby31/wasm-dolphin aff2fd5', page: location.pathname + location.search,
  device: navigator.userAgent, screen: `${screen.width}x${screen.height} @${devicePixelRatio}x, window ${innerWidth}x${innerHeight}`,
  cpus: navigator.hardwareConcurrency, memory: navigator.deviceMemory ?? '?', isolated: crossOriginIsolated,
  webgpu: 'gpu' in navigator, audioSession: 'audioSession' in navigator, standalone: matchMedia('(display-mode: standalone)').matches,
  game: game ? `${game.title} · ${game.gameId || 'no id'} · ${game.ext} · ${Math.round((game.size || 0) / 1048576)} MB` : 'missing',
  settings: JSON.stringify(settings),
});
const log = { push() {} };
const note2 = (m) => L.log('ube', m);
addEventListener('error', (e) => L.log('error', `${e.message || e} ${e.filename ? `${e.filename.split('/').pop()}:${e.lineno}` : ''}`));
addEventListener('unhandledrejection', (e) => L.log('error', `rejected: ${e.reason?.stack || e.reason?.message || e.reason}`));
addEventListener('resize', () => L.log('screen', `${innerWidth}x${innerHeight}`));
addEventListener('pagehide', () => { L.log('page', 'hidden (left the page)'); L.maybeSave(true); });
document.addEventListener('visibilitychange', () => { L.log('page', document.hidden ? 'app in background' : 'app back'); L.maybeSave(true); });
function showLog(extra) {
  if (extra) note2(extra);
  const ua = navigator.userAgent.match(/OS [\d_]+|Version\/[\d.]+/g)?.join(' ') || '';
  L.maybeSave(true);
  $('#logText').textContent = L.text();
  $('#logBox').hidden = false;
  $('#safeBtn').hidden = params.get('safe') === '1';
}
const copyReport = async () => { L.maybeSave(true); try { await navigator.clipboard.writeText(L.text()); toast('Report copied. Paste it to Claude.'); } catch { toast('Couldn’t copy'); } };
$('#copyLog').onclick = copyReport;
// Safe start: only the settings Ube 1.0 launched with, nothing experimental.
$('#safeBtn').onclick = () => { location.href = `play?${new URLSearchParams({ g: game.id, present: 'full', speed: '1', nojitcache: '1', safe: '1' })}`; };
$('#waitBtn').onclick = () => { overlay.hidden = true; resume(); };
let running = false, started = false, lastInfo = null, sessionStart = 0, reopening = false;

$('#menuBtn').innerHTML = I.pause;
$('#hud').hidden = !settings.showHud;
if ((settings.layout || 'tour') === 'tour') document.body.classList.add('tour');
if (settings.view === 'zoom') document.body.classList.add('zoom');
$('#pad').addEventListener('pointerdown', () => setTimeout(() => $('#pad').classList.add('used'), 2500), { once: true });
document.documentElement.style.setProperty('--controls-opacity', settings.controlsOpacity);

if (!game) {
  $('#startTitle').textContent = 'Game not found';
  note.textContent = 'It may have been removed. Go back and pick a game from your library.';
  startBtn.hidden = true;
  throw new Error('no game');
}
document.title = `${game.title} · Ube`;
$('#startTitle').textContent = game.title;

/* ---------- Controls ---------- */
let profile = S.getProfile(game.key);
const touch = new TouchController({
  pad: $('#pad'), keys: document.querySelectorAll('.key'), profile, stickRadius: settings.stickRadius, vibrate: settings.vibrate,
});
const label = (a) => (S.ACTIONS.find(([v]) => v === a)?.[1] || a);
function hint() {
  const two = profile.twoFinger === 'cstick' ? 'camera' : profile.twoFinger === 'dpad' ? 'D-pad' : '';
  $('#padHint').innerHTML = `<b>Drag</b> to move · <b>Tap</b> ${esc(label(profile.tap))} · <b>Swipe</b> ${esc(label(profile.swipe))}${two ? ` · <b>Two fingers</b> ${two}` : ''}`;
}
hint();

/* ---------- Emulator ---------- */
// The engine's own status lines are technical; show them only while starting, and never raw 'undefined' noise.
const status = (m) => { const t = String(m || ''); $('#statusLine').textContent = running || /undefined|worker sent an error/i.test(t) ? '' : t; };
const audio = new AudioController();
const host = new EmulatorHost({ canvas, onFrame,
  onGpuDeviceLost: (e) => L.log('gpu-error', `device lost: ${JSON.stringify(e).slice(0, 300)}`),
  onGpuRecovering: (e) => L.log('gpu', `recovering: ${JSON.stringify(e ?? {}).slice(0, 200)}`),
  onStatus: (m) => { if (/Unknown upstream worker message: (pause|start)/.test(m)) return; L.log('engine', m); status(m); }, onMode: () => {} });
audio.setSource((frames) => host.mixAudio(frames));
audio.setTransportBridge((config) => host.configureAudioWorklet(config));

let hudAt = 0;
function onFrame(info) {
  lastInfo = info;
  audio.update?.(info.buttonMask, info.running);
  if (started && !gotFrame && ((info.presentationFps ?? info.fps ?? 0) > 0 || (info.gameSpeed ?? 0) > 0)) { gotFrame = true; L.log('video', 'first game frames'); }
  const now = performance.now();
  if (!settings.showHud || now - hudAt < 500) return;
  hudAt = now;
  // Show the game's real picture rate where the engine measures it (the Processor renderer hashes each new picture);
  // the display rate alone said 60 while Wind Waker was drawing 6-8 new pictures a second.
  const real = info.visualSampleSource === 'xfb-hash' && Number.isFinite(info.visualChangeFps);
  const fps = Math.round(real ? info.visualChangeFps : (info.presentationFps ?? info.fps ?? 0)), speed = Math.round(info.gameSpeed ?? 0);
  $('#hudFps').textContent = fps;
  $('#hudFps').className = real && fps < 25 ? 'slow' : '';
  const sp = $('#hudSpeed'); sp.textContent = `${speed}%`; sp.className = speed && speed < 90 ? 'slow' : '';
}

// Input: touch plus any Bluetooth controller, sent only when it changes.
let lastSent = '', lastNames = '', inputChanges = 0, lastRaf = 0, maxRafGap = 0;
function pumpInput() {
  const t = touch.read();
  let pressed = t.pressed, analog = t.analog;
  const pad = selectPreferredGamepad?.(navigator.getGamepads?.() || []);
  if (pad) {
    const g = readGamepadInput(pad);
    pressed = new Set([...pressed, ...g.pressed]);
    const centered = (v) => Math.abs(v - 0x80) < 6;
    analog = {
      stickX: centered(analog.stickX) ? g.state.stickX : analog.stickX,
      stickY: centered(analog.stickY) ? g.state.stickY : analog.stickY,
      cStickX: centered(analog.cStickX) ? g.state.cStickX : analog.cStickX,
      cStickY: centered(analog.cStickY) ? g.state.cStickY : analog.cStickY,
      triggerLeft: g.state.triggerLeft, triggerRight: g.state.triggerRight,
    };
  }
  const state = inputStateFromPressed(pressed, analog);
  const key = JSON.stringify(state);
  if (key !== lastSent) {
    lastSent = key; host.setInputState(state); inputChanges += 1;
    const names = [...pressed].sort().join('+');
    if (names !== lastNames) { L.log('input', names || 'released'); lastNames = names; }
  }
  const now = performance.now();
  if (lastRaf) maxRafGap = Math.max(maxRafGap, now - lastRaf);
  lastRaf = now;
  requestAnimationFrame(pumpInput);
}

let file = null, gotFrame = false, audioReady = null;
// The engine's Graphics chip renderer is unfinished: on iPhone it ran Mario Kart at 11-35 fps and then stopped the
// picture, while the Processor renderer held 60. So game profiles that ask for it only apply off iPhone.
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const profileRenderer = () => (isIOS ? null : lookupGameProfile(game.gameId)?.renderer);
const onGraphicsChip = () => params.get('video') === 'wgpu' || (!params.get('video') && S.getSettings().renderer === 'wgpu') || (!params.get('video') && S.getSettings().renderer === 'auto' && profileRenderer() === 'hardware');

/* ---------- Sound ---------- */
// Runs inside the tap: iOS only lets a page make sound if it asks during a tap. 'playback' also keeps the
// sound on when the phone's silent switch is on, the same as a music app.
function unlockAudio() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* older iOS */ }
  audioReady = audio.ensureContext().catch((e) => note2(`sound context: ${e.message}`));
  try { // a tiny silent sound finishes the unlock on older iPhones
    const c = audio.context;
    if (c) { const b = c.createBufferSource(); b.buffer = c.createBuffer(1, 1, 22050); b.connect(c.destination); b.start(0); }
  } catch { /* fine */ }
}
// Runs after the game is mounted: the engine can only take the unmute (and the smooth sound path) once it exists.
async function enableSound() {
  if (S.getSettings().sound === false) { host.setAudioMuted(true); return; }
  try {
    await audioReady;
    // As the engine's own page does: retry the worklet now that a core exists, then unmute.
    if (audio.retryWorkletTransport) await audio.retryWorkletTransport();
    else if (audio.requestedTransport === 'worklet' && audio.activeTransport !== 'worklet') await audio.tryEnableWorkletTransport();
    await audio.setMuted(false);
  } catch (e) { note2(`sound: ${e.message}`); }
  host.setAudioMuted(audio.muted);
  note2(`sound ${audio.activeTransport} ${audio.stats} ${audio.context?.state || 'no-context'} ${audio.context?.sampleRate || ''}${audio.transportFallbackReason ? ` (${audio.transportFallbackReason})` : ''}`);
}
const soundLabel = () => (audio.muted ? 'Off' : audio.activeTransport === 'worklet' ? 'Smooth engine' : 'Classic engine') + (audio.context && audio.context.state !== 'running' ? ` · ${audio.context.state}` : '');

(async () => {
  try {
    note.textContent = 'Loading the emulator…';
    file = await S.gameFile(game);
    await host.init();
    if (!crossOriginIsolated) note.textContent = 'This page isn’t isolated, so the emulator may not start. Try reopening Ube.';
    else note.textContent = params.get('slot') ? `Ready. You’ll pick up from save slot ${params.get('slot')}.` : 'Ready when you are.';
    startBtn.disabled = false;
    startBtn.innerHTML = `${I.play}${params.get('slot') ? 'Resume' : 'Play'}`;
  } catch (error) {
    note.textContent = error?.name === 'NotFoundError' ? 'The game file is missing from this phone. Remove it from your library and add it again.' : `The emulator couldn’t load: ${error?.message || error}`;
    startBtn.textContent = 'Can’t start';
    showLog(`load failed: ${error?.stack || error}`);
  }
})();

startBtn.onclick = async () => {
  startBtn.disabled = true;
  $('#waitBtn').hidden = true;
  unlockAudio();
  try {
    if (!started) {
      startBtn.textContent = 'Starting…';
      note2('start');
      if (S.getSettings().renderer === 'auto' && params.get('safe') !== '1' && !params.get('video')) {
        const p = lookupGameProfile(game.gameId);
        if (p) L.log('ube', `game profile: ${p.renderer} (${p.why || ''})${isIOS && p.renderer === 'hardware' ? ' — skipped on iPhone, using Processor' : ''}`);
        if (p && isIOS) p.renderer = 'software';
        if (p) host.applyVideoBackend(p.renderer === 'hardware' ? 'WebGPU-Real' : 'Software Renderer');
      }
      const t = performance.now();
      const secs = () => Math.round((performance.now() - t) / 1000);
      const tick = setInterval(() => {
        startBtn.textContent = `Starting… ${secs()} s`;
        if (secs() % 5 === 0) L.log('ube', `still starting (${secs()} s)${document.hidden ? ', app in background' : ''}`);
        if (secs() === 20) note.textContent = 'This is taking longer than usual. Keep Ube open.';
        if (secs() === 45) { note.textContent = 'Still starting. If it stays stuck, close Ube, reopen it and try Safe start.'; showLog('start is taking over 45 s'); }
      }, 1000);
      try { await host.mountFile(file); } finally { clearInterval(tick); }
      note2(`mounted in ${((performance.now() - t) / 1000).toFixed(1)} s, mode ${host.mode}`);
      if (host.mode !== 'dolphin') throw new Error('the emulator core didn’t start on this device');
      started = true;
      S.updateGame(game.id, { lastPlayed: Date.now() });
      resume();
      overlay.hidden = true;
      requestAnimationFrame(pumpInput);
      enableSound();
      watchdog();
      const slot = params.get('slot');
      if (slot) setTimeout(() => loadSlot(slot, true), 2500);
      return;
    }
    if (audio.context?.state === 'suspended') audio.context.resume().catch(() => {});
    resume();
    overlay.hidden = true;
  } catch (error) {
    startBtn.disabled = false;
    startBtn.innerHTML = `${I.play}Try again`;
    note.textContent = `Couldn’t start: ${error?.message || error}`;
    showLog(`failed: ${error?.stack || error}`);
  }
};

// Graphics chip renderer: pull the engine's renderer diagnostics every 5 s, and in full when the picture stalls.
const seenDiag = { errors: 0, printErr: 0, status: 0, fatal: 0 };
let diagBusy = false;
const brief = (o, n = 900) => { try { return JSON.stringify(o, (k, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v)).slice(0, n); } catch { return String(o); } };
async function gpuDiagnostics(full) {
  if (diagBusy || host.mode !== 'dolphin' || !host.adapter?.request) return;
  diagBusy = true;
  try {
    const d = await host.adapter.request('rendererDiagnostics');
    const fresh = (key, list) => { const out = (list || []).slice(seenDiag[key]); seenDiag[key] = (list || []).length; return out; };
    for (const e of fresh('errors', d.errors)) L.log('gpu-error', brief(e, 600), 600);
    for (const e of fresh('printErr', d.emscriptenPrintErr)) L.log('core-stderr', brief(e, 400));
    for (const e of fresh('fatal', d.fatalStatusHistory)) L.log('gpu-fatal', brief(e, 600), 600);
    for (const e of fresh('status', d.statusHistory)) L.log('gpu-status', brief(e, 300));
    L.log('gpu', `presenter ${d.activePresenterBackend} · cadence ${brief(d.wgpuVisualCadence, 500)} · transport ${brief(d.workerTransport, 500)}`, 1200);
    if (full) {
      for (const k of ['runtimeConfig', 'outputContract', 'wgpuReplayClassifier', 'wgpuReplayOps', 'wgpuSemanticRuntime', 'wgpuOwnershipTrace', 'metrics', 'coreSelection'])
        L.log('gpu-dump', `${k}: ${brief(d[k], 2500)}`, 2600);
    }
  } catch (e) { L.log('gpu', `diagnostics failed: ${e.message}`); }
  diagBusy = false;
}
let diagTick = 0;

// Once a second: video, sound and main-thread health, plus warnings when something stalls.
let prevAudio = null, prevTick = 0, prevCtxTime = 0, prevFrame = -1, frameAt = 0, flags = {};
function sampler() {
  const now = performance.now();
  const drift = prevTick ? now - prevTick - 1000 : 0; prevTick = now;
  const i = lastInfo || {};
  const a = audio.causalTelemetry?.() || {};
  const d = (k) => (prevAudio ? (a[k] || 0) - (prevAudio[k] || 0) : 0);
  const ctx = audio.context;
  const ctxAdv = ctx ? ctx.currentTime - prevCtxTime : 0; prevCtxTime = ctx?.currentTime || 0;
  if (i.frame !== prevFrame) { prevFrame = i.frame; frameAt = now; }
  const ring = a.workletRing || {};
  L.sample({
    mode: host.mode === 'dolphin' ? 'game' : 'idle', run: running ? 1 : 0, fps: r1(i.presentationFps ?? i.fps), core: r1(i.coreFps), spd: r1(i.gameSpeed),
    vis: r1(i.visualChangeFps), maxms: r1(i.presentationMaxIntervalMs), long: i.presentationLongFrameCount ?? '', drop: i.presentationLifetimeDropCount ?? '',
    lag: r1(i.presentationFrameLag), qage: r1(i.presentationQueueAgeMs),
    snd: audio.muted ? 'off' : (a.activeTransport || '?'), ctx: ctx ? ctx.state.slice(0, 3) : '-', ctxadv: r1(ctxAdv),
    under: d('underrunCount'), over: d('overrunCount'), miss: d('pumpMissCount'), gapmax: r1(a.pumpGapMaxMs), mix: r1(a.mixRoundTripAverageMs),
    lead: r1((a.scheduleLeadSeconds || 0) * 1000), buf: ring.fillFrames != null ? Math.round(ring.fillFrames / 48) : '', empty: ring.producerEmptyMixes ?? '', pgap: r1(ring.producerTimerGapMaxMs), src: (i.visualSampleSource || '').slice(0, 6),
    raf: r1(maxRafGap), drift: r1(drift), inp: inputChanges,
  });
  prevAudio = a; maxRafGap = 0; inputChanges = 0;
  if (!running || !started) return;
  if (onGraphicsChip() && ++diagTick % 5 === 0) gpuDiagnostics(diagTick === 10);
  const warn = (k, on, msg) => { if (on && !flags[k]) L.log('warn', msg); if (!on && flags[k]) L.log('ok', `${k} recovered`); flags[k] = on; };
  warn('game', now - frameAt > 2500, 'game frame counter stopped (emulation stalled)');
  const stalled = (i.presentationFps ?? 0) === 0 && (i.coreFps ?? 0) > 0;
  if (stalled && !flags.picture) status(onGraphicsChip() ? 'The picture stopped. Pause → Renderer to switch to Processor.' : 'The picture stopped. Pause → Restart if it doesn’t come back.');
  if (stalled && !flags.picture && onGraphicsChip()) gpuDiagnostics(true);
  warn('picture', stalled, `picture stopped while the game still runs (video output stalled, ${onGraphicsChip() ? 'Graphics chip' : 'Processor'})`);
  warn('mainthread', drift > 400, `page was blocked for ${Math.round(drift)} ms`);
  warn('sound', !audio.muted && ctx && ctx.state !== 'running', `sound context is ${ctx?.state}`);
  if (d('underrunCount') > 3) L.log('sound', `${d('underrunCount')} gaps in the sound this second`);
}
setInterval(sampler, 1000);

// If no picture shows up, say so instead of sitting on a black screen.
function watchdog() {
  setTimeout(() => {
    if (gotFrame || !started) return;
    pause();
    overlay.hidden = false;
    $('#startTitle').textContent = 'Still starting…';
    note.textContent = 'No picture after 30 seconds. You can keep waiting, or try Safe start, which uses the simplest settings.';
    startBtn.hidden = true;
    $('#waitBtn').hidden = false;
    showLog('no frames after 30 s');
  }, 30000);
}

// The engine ignores plain pause/start ("Unknown upstream worker message"), so pause the core itself.
// It also tells the speed system the stop is on purpose, so it doesn't switch itself off after a long break.
function corePause(paused) {
  if (host.mode !== 'dolphin' || !host.adapter?.request) return;
  host.adapter.request('validationSetCorePaused', { paused })
    .then((r) => L.log('ube', `core ${paused ? 'paused' : 'resumed'}${r?.coreStateName ? ` (${r.coreStateName})` : ''}${r?.error ? ` ${r.error}` : ''}`))
    .catch((e) => L.log('ube', `core pause failed: ${e.message}`));
}
function resume() {
  L.log('ube', 'run');
  corePause(false); host.start(); running = true; sessionStart = performance.now(); status('');
  if (!audio.muted && audio.context?.state === 'suspended') audio.context.resume().catch(() => {});
}
function pause() {
  if (!running) return;
  L.log('ube', 'pause'); host.pause(); corePause(true); running = false; touch.releaseAll();
  audio.context?.suspend?.().catch(() => {});
  const ms = performance.now() - sessionStart;
  const g = S.getGame(game.id); if (g) S.updateGame(game.id, { playMs: (g.playMs || 0) + ms, lastPlayed: Date.now() });
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && running) {
    pause();
    overlay.hidden = false; $('#startTitle').textContent = 'Paused'; note.textContent = game.title;
    startBtn.hidden = false; startBtn.disabled = false; startBtn.innerHTML = `${I.play}Resume`;
  }
});
addEventListener('pagehide', pause);

/* ---------- Save states ---------- */
function thumbnail() {
  try {
    const c = document.createElement('canvas'); c.width = 192; c.height = 144;
    c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.7);
  } catch { return null; }
}
async function saveSlot(slot) {
  const a = host.adapter;
  if (typeof a?.saveStateFile !== 'function') { host.saveState(); toast('Saved inside the emulator (this build can’t keep it after you close Ube)'); return; }
  const r = await a.saveStateFile();
  if (!r?.bytes) throw new Error(r?.error || 'the emulator didn’t return a save');
  await S.putState(game.key, String(slot), { bytes: r.bytes, thumb: thumbnail(), title: game.title });
  toast(`Saved to slot ${slot}`);
}
async function loadSlot(slot, quiet) {
  const st = await S.getState(game.key, String(slot));
  if (!st?.bytes) { if (!quiet) toast(`Slot ${slot} is empty`); return; }
  const r = await host.adapter?.loadStateFile?.(new Uint8Array(st.bytes));
  if (r && r.loaded === false) toast(`Couldn’t load slot ${slot}${r.error ? `: ${r.error}` : ''}`, 4000);
  else toast(`Loaded slot ${slot}`);
}

/* ---------- Pause menu ---------- */
$('#menuBtn').onclick = openMenu;
async function openMenu() {
  if (!started) return;
  const wasRunning = running;
  pause();
  const states = await S.listStates(game.key).catch(() => []);
  const slotRow = (n) => {
    const st = states.find((s) => s.slot === String(n));
    return `<div class="row"><img class="thumb" src="${st?.thumb || 'icons/icon-192.png'}" alt="">
      <span class="tx"><b>Slot ${n}</b><small>${st ? esc(new Date(st.at).toLocaleString()) : 'Empty'}</small></span>
      <button class="btn tonal" type="button" data-save="${n}" style="min-height:40px;padding:0 14px">Save</button>
      ${st ? `<button class="btn" type="button" data-load="${n}" style="min-height:40px;padding:0 14px">Load</button>` : ''}</div>`;
  };
  const { el, close } = sheet(`<h3>${esc(game.title)}</h3>
    <div class="actions" style="justify-content:stretch;margin:0 0 14px"><button class="btn" type="button" id="mResume" style="flex:1">${I.play}Resume</button></div>
    <h3 style="font-size:16px">Save states</h3>
    <div class="list">${[1, 2, 3].map(slotRow).join('')}</div>
    <h3 style="font-size:16px;margin-top:18px">This game</h3>
    <div class="list">
      <label class="row">${audio.muted ? I.mute : I.sound}<span class="tx"><b>Sound</b><small>${esc(soundLabel())}</small></span>${switchHtml('mSound', !audio.muted)}</label>
      ${document.body.classList.contains('tour') ? `<label class="row"><span class="tx"><b>Zoom to fill</b><small>Fills the height, trims the sides</small></span>${switchHtml('mZoom', document.body.classList.contains('zoom'))}</label>` : ''}
      <label class="row"><span class="tx"><b>Show speed and FPS</b></span>${switchHtml('mHud', S.getSettings().showHud)}</label>
      <button class="row" type="button" id="mControls">${I.controls}<span class="tx"><b>Controls for this game</b><small>${S.hasOwnProfile(game.key) ? 'Custom layout' : 'Using your default layout'}</small></span></button>
      <button class="row" type="button" id="mRenderer"><span class="tx"><b>Renderer: ${onGraphicsChip() ? 'Graphics chip (experimental)' : 'Processor'}</b><small>Tap to restart this game on the other one</small></span></button>
      <button class="row" type="button" id="mReport"><span class="tx"><b>Copy debug report</b><small>Everything Claude needs to fix a problem</small></span></button>
      <button class="row" type="button" id="mRestart"><span class="tx"><b>Restart game</b></span></button>
      <a class="row" href="./" id="mQuit">${I.back}<span class="tx"><b>Quit to library</b></span></a>
    </div>`, { onClose: () => { if (wasRunning && overlay.hidden && !reopening) resume(); reopening = false; } });
  const done = () => { close(); };
  el.querySelector('#mResume').onclick = done;
  for (const b of el.querySelectorAll('[data-save]')) b.onclick = async () => { b.disabled = true; try { await saveSlot(b.dataset.save); } catch (e) { toast(`Couldn’t save: ${e.message}`, 4000); } done(); };
  for (const b of el.querySelectorAll('[data-load]')) b.onclick = async () => { done(); await loadSlot(b.dataset.load); };
  el.querySelector('#mSound').onchange = async (e) => {
    S.setSettings({ sound: e.target.checked });
    if (e.target.checked) { unlockAudio(); await enableSound(); } else { await audio.setMuted(true); host.setAudioMuted(true); }
  };
  el.querySelector('#mZoom')?.addEventListener('change', (e) => { document.body.classList.toggle('zoom', e.target.checked); S.setSettings({ view: e.target.checked ? 'zoom' : 'fit' }); });
  el.querySelector('#mHud').onchange = (e) => { S.setSettings({ showHud: e.target.checked }); settings.showHud = e.target.checked; $('#hud').hidden = !e.target.checked; };
  el.querySelector('#mRenderer').onclick = () => {
    const onGpu = onGraphicsChip();
    const q = new URLSearchParams(location.search); q.set('video', onGpu ? 'software' : 'wgpu'); q.delete('slot');
    if (onGpu) q.set('pacing', 'tick'); else q.delete('pacing');
    L.log('ube', `switching renderer to ${onGpu ? 'Processor' : 'Graphics chip'}`); L.maybeSave(true);
    location.href = `play?${q}`;
  };
  el.querySelector('#mReport').onclick = () => { copyReport(); };
  el.querySelector('#mControls').onclick = () => { reopening = true; close(); openControls(wasRunning); };
  el.querySelector('#mRestart').onclick = () => { if (confirm('Restart the game? Unsaved progress is lost.')) { close(); location.reload(); } };
}

function openControls(wasRunning) {
  const { el, close } = sheet(`<h3>Controls for ${esc(game.title)}</h3><div id="pe"></div>
    <div class="actions"><button class="btn text" type="button" id="peReset">Use my default layout</button><button class="btn" type="button" id="peDone">Done</button></div>`,
  { onClose: () => { if (wasRunning) resume(); } });
  const apply = () => { profile = S.getProfile(game.key); touch.setProfile(profile); hint(); };
  profileEditor(el.querySelector('#pe'), game.key, apply);
  el.querySelector('#peReset').onclick = () => { S.clearProfile(game.key); apply(); profileEditor(el.querySelector('#pe'), game.key, apply); toast('Using your default layout'); };
  el.querySelector('#peDone').onclick = close;
}
