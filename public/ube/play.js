// Ube's game screen: runs the Dolphin core (wasm-dolphin) with Ube's own controls, readout and pause menu.
import * as S from './store.js';
import { I, esc, toast, sheet, switchHtml } from './ui.js';
import { TouchController } from './controls.js';
import { profileEditor } from './library-profile.js';
import { EmulatorHost } from '../src/core-host.js';
import { AudioController } from '../src/audio.js';
import { inputStateFromPressed, readGamepadInput, selectPreferredGamepad } from '../src/input.js';
import { lookupGameProfile } from '../src/game-profiles.js';

const $ = (q) => document.querySelector(q);
const params = new URLSearchParams(location.search);
const game = S.getGame(params.get('g'));
const settings = S.getSettings();
const canvas = $('#screen');
const overlay = $('#startOverlay');
const startBtn = $('#startBtn');
const note = $('#startNote');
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
const host = new EmulatorHost({ canvas, onFrame, onStatus: (m) => status(m), onMode: () => {} });
audio.setSource((frames) => host.mixAudio(frames));
audio.setTransportBridge((config) => host.configureAudioWorklet(config));

let hudAt = 0;
function onFrame(info) {
  lastInfo = info;
  const now = performance.now();
  if (!settings.showHud || now - hudAt < 500) return;
  hudAt = now;
  const fps = Math.round(info.presentationFps ?? info.fps ?? 0), speed = Math.round(info.gameSpeed ?? 0);
  $('#hudFps').textContent = fps;
  const sp = $('#hudSpeed'); sp.textContent = `${speed}%`; sp.className = speed && speed < 90 ? 'slow' : '';
}

// Input: touch plus any Bluetooth controller, sent only when it changes.
let lastSent = '';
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
  if (key !== lastSent) { lastSent = key; host.setInputState(state); }
  requestAnimationFrame(pumpInput);
}

let file = null;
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
  }
})();

startBtn.onclick = async () => {
  startBtn.disabled = true;
  try {
    // The tap is what lets iOS play sound.
    try { await audio.setMuted(false); } catch { /* no sound is better than no game */ }
    host.setAudioMuted(audio.muted);
    if (!started) {
      startBtn.textContent = 'Starting…';
      if (S.getSettings().renderer === 'auto') {
        const p = lookupGameProfile(game.gameId);
        if (p) host.applyVideoBackend(p.renderer === 'hardware' ? 'WebGPU-Real' : 'Software Renderer');
      }
      await host.mountFile(file);
      if (host.mode !== 'dolphin') throw new Error('the emulator core didn’t start on this device');
      started = true;
      S.updateGame(game.id, { lastPlayed: Date.now() });
      const slot = params.get('slot');
      if (slot) setTimeout(() => loadSlot(slot, true), 1500);
    }
    resume();
    overlay.hidden = true;
    requestAnimationFrame(pumpInput);
  } catch (error) {
    startBtn.disabled = false;
    startBtn.innerHTML = `${I.play}Try again`;
    note.textContent = `Couldn’t start: ${error?.message || error}`;
  }
};

function resume() { host.start(); running = true; sessionStart = performance.now(); status(''); }
function pause() {
  if (!running) return;
  host.pause(); running = false; touch.releaseAll();
  const ms = performance.now() - sessionStart;
  const g = S.getGame(game.id); if (g) S.updateGame(game.id, { playMs: (g.playMs || 0) + ms, lastPlayed: Date.now() });
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && running) {
    pause();
    overlay.hidden = false; $('#startTitle').textContent = 'Paused'; note.textContent = game.title;
    startBtn.disabled = false; startBtn.innerHTML = `${I.play}Resume`;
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
      <label class="row">${audio.muted ? I.mute : I.sound}<span class="tx"><b>Sound</b></span>${switchHtml('mSound', !audio.muted)}</label>
      <label class="row"><span class="tx"><b>Show speed and FPS</b></span>${switchHtml('mHud', S.getSettings().showHud)}</label>
      <button class="row" type="button" id="mControls">${I.controls}<span class="tx"><b>Controls for this game</b><small>${S.hasOwnProfile(game.key) ? 'Custom layout' : 'Using your default layout'}</small></span></button>
      <button class="row" type="button" id="mRestart"><span class="tx"><b>Restart game</b></span></button>
      <a class="row" href="./" id="mQuit">${I.back}<span class="tx"><b>Quit to library</b></span></a>
    </div>`, { onClose: () => { if (wasRunning && overlay.hidden && !reopening) resume(); reopening = false; } });
  const done = () => { close(); };
  el.querySelector('#mResume').onclick = done;
  for (const b of el.querySelectorAll('[data-save]')) b.onclick = async () => { b.disabled = true; try { await saveSlot(b.dataset.save); } catch (e) { toast(`Couldn’t save: ${e.message}`, 4000); } done(); };
  for (const b of el.querySelectorAll('[data-load]')) b.onclick = async () => { done(); await loadSlot(b.dataset.load); };
  el.querySelector('#mSound').onchange = async (e) => { await audio.setMuted(!e.target.checked); host.setAudioMuted(audio.muted); };
  el.querySelector('#mHud').onchange = (e) => { S.setSettings({ showHud: e.target.checked }); settings.showHud = e.target.checked; $('#hud').hidden = !e.target.checked; };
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
