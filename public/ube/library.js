// Ube's home: the game library, saves, default controls and settings.
import * as S from './store.js';
import { I, esc, toast, sheet, coverHtml, switchHtml } from './ui.js';
import { readGameId } from '../src/game-profiles.js';
import { profileEditor } from './library-profile.js';
import { lastReport } from './logger.js';

export const VERSION = '1.7.0';
const $ = (q) => document.querySelector(q);
let sortBy = 'recent';

/* ---------- Navigation ---------- */
for (const el of document.querySelectorAll('[data-icon]')) el.innerHTML = I[el.dataset.icon];
$('#searchIcon').innerHTML = I.search;
$('#fabIcon').innerHTML = I.add;
const TITLES = { library: 'Ube', saves: 'Saves', controls: 'Controls', settings: 'Settings' };
function show(page) {
  for (const b of document.querySelectorAll('.nav button')) {
    if (b.dataset.page === page) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  for (const p of document.querySelectorAll('.page')) p.hidden = p.id !== `page-${page}`;
  $('#pageTitle').textContent = TITLES[page];
  $('#addGame').hidden = page !== 'library';
  ({ library: renderLibrary, saves: renderSaves, controls: renderControls, settings: renderSettings })[page]();
  history.replaceState(null, '', page === 'library' ? location.pathname : `#${page}`);
  scrollTo(0, 0);
}
for (const b of document.querySelectorAll('.nav button')) b.addEventListener('click', () => show(b.dataset.page));

/* ---------- Library ---------- */
function playUrl(game, slot) {
  const s = S.getSettings();
  // jitwarmup=700 and the rest follow wasm-dolphin's recommended playable settings: the speed compiler starts after
  // about 12 s of stable video instead of about a minute.
  const q = new URLSearchParams({ g: game.id, present: s.resolution, speed: s.speed, core: 'upstream', cpu: 'dual', wasmjit: '1', jitwarmup: '700', fastsw: s.picture, oc: s.cpuClock });
  if (s.renderer !== 'auto') q.set('video', s.renderer);
  // pacing=tick re-paints the last frame on a steady 60 Hz tick: right for the Processor renderer, but the engine notes it
  // flickers a stale frame on the Graphics chip, which presents on its own (the engine then uses smooth).
  if (s.renderer !== 'wgpu') q.set('pacing', 'tick');
  // The engine's saved speed-ups (its JIT cache) grow past 20,000 pieces and can run an iPhone out of memory at start.
  if (!s.jitCache) q.set('nojitcache', '1');
  // Keep the speed booster (JIT) on: its self-shutoff caused 3-5 s near-freezes at 4% speed on iPhone.
  if (s.jitAlwaysOn !== false) q.set('forcejit', '1');
  // Background compiling is built into Ube's default core; off loads the untouched upstream core instead.
  if (s.asyncJit === false) q.set('coreid', '4684fa49fd71dcb09ce4f0c305decc224f665f58306f0faf7ce322c2765a9c3c');
  if ((s.soundEngine || 'smooth') === 'smooth') q.set('audiotransport', 'worklet');
  if (slot != null) q.set('slot', slot);
  return `play?${q}`;
}

// One-time cleanup of the engine's old saved speed-ups, which made starts hang (Ube 1.4).
function clearJitCache() {
  return new Promise((resolve) => {
    try { const r = indexedDB.deleteDatabase('dolphin-jit-cache'); r.onsuccess = r.onerror = r.onblocked = () => resolve(); } catch { resolve(); }
  });
}
try { if (!localStorage.getItem('ube.jitcacheOff2')) { S.setSettings({ jitCache: false }); localStorage.setItem('ube.jitcacheOff2', '1'); } } catch { /* fine */ }
try { if (!localStorage.getItem('ube.jitCleared')) clearJitCache().then(() => localStorage.setItem('ube.jitCleared', '1')); } catch { /* fine */ }

async function renderLibrary() {
  const q = $('#search').value.trim().toLowerCase();
  let games = S.listGames();
  if (sortBy === 'name') games.sort((a, b) => a.title.localeCompare(b.title));
  const shown = q ? games.filter((g) => g.title.toLowerCase().includes(q) || (g.gameId || '').toLowerCase().includes(q)) : games;

  // Continue card: the most recently played game, with its latest save state picture.
  const last = games.filter((g) => g.lastPlayed).sort((a, b) => b.lastPlayed - a.lastPlayed)[0];
  const cont = $('#continue');
  if (last && !q) {
    const states = await S.listStates(last.key).catch(() => []);
    const st = states[0];
    cont.innerHTML = `<article class="continue"><span class="label">CONTINUE</span>
      <div class="frame">${st?.thumb ? `<img src="${st.thumb}" alt="">` : coverHtml(last, S.coverColors(last.title))}
        ${st ? `<span class="badge">Saved ${esc(S.ago(st.at).replace('Played ', '').replace('just now', 'just now'))}</span>` : ''}</div>
      <div class="info"><div><div class="title">${esc(last.title)}</div><div class="meta">${esc(S.formatPlayTime(last.playMs))}${st ? ` · Slot ${esc(st.slot)}` : ''}</div></div>
      <a class="btn" href="${playUrl(last, st ? st.slot : null)}">${I.play}Resume</a></div></article>`;
  } else cont.innerHTML = '';

  const grid = $('#games');
  $('#addGame').hidden = !games.length; // the empty state has its own Add button
  if (!games.length) {
    grid.style.display = 'block';
    grid.innerHTML = `<div class="empty"><img src="icons/icon-192.png" alt=""><b>No games yet</b>Add a game you dumped from your own disc: .iso, .gcm, .ciso, .gcz, .rvz, .wia, .wbfs or a .7z with one inside. Ube keeps it on this phone.<div style="margin-top:16px"><button class="btn" type="button" id="emptyAdd">${I.add}Add a game</button></div></div>`;
    $('#emptyAdd').onclick = pick;
    return;
  }
  grid.style.display = '';
  grid.innerHTML = shown.length ? shown.map((g) => `<div class="card" data-id="${g.id}">
      <a href="${playUrl(g)}" aria-label="Play ${esc(g.title)}">${coverHtml(g, S.coverColors(g.title))}</a>
      <div class="t">${esc(g.title)}</div><div class="m">${esc(S.ago(g.lastPlayed))}</div>
      <button class="more" type="button" aria-label="Options for ${esc(g.title)}" data-more="${g.id}">${I.more}</button></div>`).join('')
    : `<div class="empty" style="grid-column:1/-1">No game matches “${esc(q)}”.</div>`;
  for (const b of grid.querySelectorAll('[data-more]')) b.onclick = () => gameMenu(S.getGame(b.dataset.more));
}
$('#search').addEventListener('input', renderLibrary);
$('#sortBtn').onclick = () => { sortBy = sortBy === 'recent' ? 'name' : 'recent'; $('#sortBtn').textContent = sortBy === 'recent' ? 'Recent' : 'A–Z'; renderLibrary(); };

function gameMenu(g) {
  if (!g) return;
  const { el, close } = sheet(`<h3>${esc(g.title)}</h3>
    <p class="note">${esc([g.gameId, g.ext?.toUpperCase(), S.formatBytes(g.size || 0), S.formatPlayTime(g.playMs)].filter(Boolean).join(' · '))}${g.fromArchive ? `<br>Unpacked from ${esc(g.fromArchive)}` : ''}</p>
    <div class="list" style="margin-top:12px">
      <a class="row" href="${playUrl(g)}">${I.play}<span class="tx"><b>Play</b></span></a>
      <button class="row" type="button" data-a="rename"><span class="tx"><b>Rename</b></span></button>
      <button class="row" type="button" data-a="export">${I.download}<span class="tx"><b>Export saves</b><small>A file you can keep or move to another device</small></span></button>
      <button class="row" type="button" data-a="delete" style="color:var(--danger)">${I.trash}<span class="tx"><b>Remove from Ube</b><small>Frees ${esc(S.formatBytes(g.size || 0))}. Its save states go too.</small></span></button>
    </div>`);
  el.querySelector('[data-a=rename]').onclick = () => {
    const name = prompt('Game name', g.title);
    if (name?.trim()) { S.updateGame(g.id, { title: name.trim() }); close(); renderLibrary(); }
  };
  el.querySelector('[data-a=export]').onclick = async () => { await download(`${g.title} saves.ube.json`, await S.exportSaves(g.key)); close(); };
  el.querySelector('[data-a=delete]').onclick = async () => {
    if (!confirm(`Remove “${g.title}” and its save states from Ube?`)) return;
    await S.deleteGame(g.id); close(); renderLibrary(); toast('Removed');
  };
}

async function download(name, text) {
  const blob = new Blob([text], { type: 'application/json' });
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], title: name }); return; } catch { /* cancelled */ } }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/* ---------- Adding a game ---------- */
const picker = $('#picker');
function pick() { picker.value = ''; picker.click(); }
$('#addGame').onclick = pick;
picker.onchange = () => { const f = picker.files?.[0]; if (f) addGame(f); };

async function addGame(file) {
  if (!S.isAccepted(file.name)) {
    toast(`Ube can’t open “.${S.extOf(file.name) || '?'}” files. Use .iso, .gcm, .ciso, .gcz, .rvz, .wia, .wbfs or .7z.`, 4200);
    return;
  }
  if (!S.opfsAvailable() || typeof Worker === 'undefined') { toast('This browser can’t keep games. Update iOS, or open Ube in Safari.', 4200); return; }
  const { used, quota } = await S.storageInfo();
  if (quota && file.size > quota - used) { toast(`Not enough room: this needs about ${S.formatBytes(file.size)}, and ${S.formatBytes(Math.max(0, quota - used))} is free for Ube.`, 5000); return; }
  S.askPersistent();
  const id = `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const is7z = S.extOf(file.name) === '7z';
  const { el, close } = sheet(`<h3>Adding ${esc(S.titleFromName(file.name))}</h3>
    <p class="note" id="impStage">${is7z ? 'Opening the archive…' : 'Copying to Ube…'}</p>
    <div class="progress"><i id="impBar"></i></div>
    <p class="note" id="impNum">${S.formatBytes(file.size)}</p>
    <p class="note">Keep Ube open until this finishes. The game stays on this phone, so you only do this once.</p>
    <div class="actions"><button class="btn text" type="button" id="impCancel">Cancel</button></div>`);
  const worker = new Worker(new URL('./import-worker.js', import.meta.url), { type: 'module' });
  let target = null;
  const fail = async (msg) => {
    worker.terminate(); close();
    if (target) { try { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('games'); await d.removeEntry(target); } catch { /* nothing written */ } }
    if (msg) toast(msg, 5200);
  };
  el.querySelector('#impCancel').onclick = () => fail('Cancelled');
  worker.onerror = (e) => fail(`Couldn’t add the game: ${e.message || 'the import stopped'}`);
  worker.onmessage = async ({ data }) => {
    if (data.type === 'stage') el.querySelector('#impStage').textContent = data.text;
    else if (data.type === 'progress') {
      const pct = data.total ? Math.min(100, (data.done / data.total) * 100) : 0;
      el.querySelector('#impBar').style.width = `${pct}%`;
      el.querySelector('#impNum').textContent = `${Math.floor(pct)}% · ${S.formatBytes(data.done)} of ${S.formatBytes(data.total)}`;
    } else if (data.type === 'error') fail(data.message);
    else if (data.type === 'done') {
      worker.terminate();
      target = data.target;
      const game = { id, file: data.target, ext: data.ext, size: data.size, title: S.titleFromName(is7z ? data.inner : file.name), added: Date.now(), lastPlayed: 0, playMs: 0, fromArchive: is7z ? file.name : '' };
      try { game.gameId = await readGameId(await S.gameFile(game)); } catch { game.gameId = null; }
      game.key = game.gameId || id;
      S.putGame(game);
      close();
      toast(`${game.title} is ready`);
      renderLibrary();
    }
  };
  worker.postMessage({ file, targetBase: id });
}

/* ---------- Saves ---------- */
async function renderSaves() {
  const page = $('#page-saves');
  const states = await S.listStates().catch(() => []);
  const games = S.listGames();
  const titleFor = (key) => games.find((g) => g.key === key)?.title || key;
  page.innerHTML = `<p class="note" style="margin-top:0">Save states are snapshots you make from the pause menu while playing. Your in-game memory card saves are kept by the game itself.</p>
    ${states.length ? `<div class="list" style="margin-top:14px">${states.map((s) => `<div class="row"><img class="thumb" src="${s.thumb || 'icons/icon-192.png'}" alt=""><span class="tx"><b>${esc(titleFor(s.gameKey))}</b><small>Slot ${esc(s.slot)} · ${esc(new Date(s.at).toLocaleString())}</small></span><button class="icon-btn" type="button" aria-label="Delete this save" data-del="${esc(s.gameKey)}|${esc(s.slot)}">${I.trash}</button></div>`).join('')}</div>`
    : '<div class="empty" style="margin-top:14px"><b>No save states yet</b>Open the pause menu in a game and tap a slot to save.</div>'}
    <h2>Back up</h2>
    <div class="list">
      <button class="row" type="button" id="expAll">${I.download}<span class="tx"><b>Export all saves</b><small>Save states and control layouts, in one file</small></span></button>
      <label class="row" style="cursor:pointer">${I.upload}<span class="tx"><b>Import saves</b><small>From an Ube saves file</small></span><input type="file" id="impSaves" hidden></label>
    </div>`;
  for (const b of page.querySelectorAll('[data-del]')) b.onclick = async () => { const [k, slot] = b.dataset.del.split('|'); await S.deleteState(k, slot); renderSaves(); };
  page.querySelector('#expAll').onclick = async () => download('Ube saves.ube.json', await S.exportSaves());
  page.querySelector('#impSaves').onchange = async (e) => {
    const f = e.target.files?.[0]; if (!f) return;
    try { const n = await S.importSaves(await f.text()); toast(`Imported ${n} save state${n === 1 ? '' : 's'}`); renderSaves(); } catch (err) { toast(err.message, 4200); }
  };
}

/* ---------- Controls (the default layout; each game can override it in its pause menu) ---------- */

function renderControls() {
  const page = $('#page-controls');
  const s = S.getSettings();
  const pads = [...(navigator.getGamepads?.() || [])].filter(Boolean);
  page.innerHTML = `<p class="note" style="margin-top:0">The big touch area under the game is your controller. Drag anywhere to move, and the stick follows your thumb. Set what each gesture does here. Each game can have its own layout from its pause menu.</p>
    <h2>Gestures</h2><div id="prof"></div>
    <h2>Feel</h2>
    <div class="list">
      <label class="row"><span class="tx"><b>Stick size</b><small>How far you drag for a full push</small></span><input type="range" id="stickR" min="40" max="110" step="2" value="${s.stickRadius}"></label>
      <label class="row"><span class="tx"><b>Button visibility</b></span><input type="range" id="opac" min="0.35" max="1" step="0.05" value="${s.controlsOpacity}"></label>
      <label class="row"><span class="tx"><b>Vibrate on press</b><small>Where the phone supports it</small></span>${switchHtml('vib', s.vibrate)}</label>
    </div>
    <h2>Game controller</h2>
    <div class="list"><div class="row"><span class="tx"><b>${pads.length ? esc(pads[0].id.replace(/\(.*?\)/g, '').trim() || 'Controller connected') : 'No controller connected'}</b><small>Pair a Bluetooth controller in iPhone Settings, then press any button on it. Ube uses it automatically, alongside touch.</small></span></div></div>`;
  profileEditor(page.querySelector('#prof'), null);
  page.querySelector('#stickR').oninput = (e) => S.setSettings({ stickRadius: Number(e.target.value) });
  page.querySelector('#opac').oninput = (e) => S.setSettings({ controlsOpacity: Number(e.target.value) });
  page.querySelector('#vib').onchange = (e) => S.setSettings({ vibrate: e.target.checked });
}
addEventListener('gamepadconnected', () => { if (!$('#page-controls').hidden) renderControls(); });

/* ---------- Settings ---------- */
async function renderSettings() {
  const page = $('#page-settings');
  const s = S.getSettings();
  const { used, quota } = await S.storageInfo();
  const sel = (id, val, list) => `<select id="${id}">${list.map(([v, l]) => `<option value="${v}"${v === val ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  page.innerHTML = `<h2 style="margin-top:0">Performance</h2>
    <div class="list">
      <label class="row"><span class="tx"><b>Resolution</b><small>Lower is faster on older phones</small></span>${sel('res', s.resolution, [['full', 'Full'], ['0.75', '75%'], ['half', 'Half']])}</label>
      <label class="row"><span class="tx"><b>Sound engine</b><small>Smooth keeps sound clean when the phone is busy</small></span>${sel('snd', s.soundEngine || 'smooth', [['smooth', 'Smooth'], ['classic', 'Classic']])}</label>
      <label class="row"><span class="tx"><b>Layout</b><small>Full screen puts see-through controls on top of the game</small></span>${sel('lay', s.layout || 'tour', [['tour', 'Full screen'], ['split', 'Game above, pad below']])}</label>
      <label class="row"><span class="tx"><b>Full-screen view</b><small>Zoom fills the height and trims the sides</small></span>${sel('view', s.view || 'fit', [['fit', 'Whole picture'], ['zoom', 'Zoom to fill']])}</label>
      <label class="row"><span class="tx"><b>Renderer</b><small>Graphics chip is sharper and can be faster (experimental)</small></span>${sel('ren', s.renderer, [['auto', 'Auto'], ['software', 'Processor'], ['wgpu', 'Graphics chip']])}</label>
      <label class="row"><span class="tx"><b>Picture</b><small>For the Processor renderer</small></span>${sel('pic', s.picture, [['0', 'Sharp (slowest)'], ['1', 'Balanced'], ['3', 'Fast (blocky)']])}</label>
      <label class="row"><span class="tx"><b>CPU clock</b><small>Lower speeds up many games; too low can glitch</small></span>${sel('oc', s.cpuClock, [['1', '100%'], ['0.85', '85%'], ['0.7', '70%'], ['0.5', '50%']])}</label>

      <label class="row"><span class="tx"><b>Game speed</b></span>${sel('spd', s.speed, [['1', 'Normal'], ['unlimited', 'As fast as possible']])}</label>
      <label class="row"><span class="tx"><b>Show speed and FPS</b><small>A small readout on the game</small></span>${switchHtml('hud', s.showHud)}</label>
    </div>
    <h2>Storage</h2>
    <div class="list"><div class="row" style="display:block"><b style="font-weight:500">${esc(S.formatBytes(used))} used${quota ? ` of ${esc(S.formatBytes(quota))}` : ''}</b>
      <div class="storage-bar"><i style="width:${quota ? Math.min(100, (used / quota) * 100) : 0}%"></i></div>
      <small style="color:var(--muted);display:block;margin-top:8px">Games live in Ube’s private storage on this phone. Add Ube to your Home Screen so iOS keeps them.</small></div></div>
    <h2>About</h2>
    <div class="list">
      <label class="row"><span class="tx"><b>Background compiling</b><small>Compiles new game code without freezing the game. Turns itself off if it can’t help</small></span>${switchHtml('ajit', s.asyncJit !== false)}</label>
      <label class="row"><span class="tx"><b>Speed booster always on</b><small>Stops the multi-second slowdowns. Turn off if a game crashes</small></span>${switchHtml('jitOn', s.jitAlwaysOn !== false)}</label>
      <label class="row"><span class="tx"><b>Remember speed-ups</b><small>Experimental. Saving each new speed-up froze games for about a second at a time</small></span>${switchHtml('jitc', !!s.jitCache)}</label>
      <button class="row" type="button" id="clearJit"><span class="tx"><b>Clear saved speed-ups</b><small>Fixes a game that hangs on Starting…</small></span></button>
      <button class="row" type="button" id="copyReport"><span class="tx"><b>Copy debug reports</b><small>Your last 3 games, saved as you play, even if one froze</small></span></button>
      <div class="row"><img src="icons/mark.png" alt="" style="width:40px;height:40px;border-radius:12px"><span class="tx"><b>Ube ${VERSION}</b><small>Plays games you dumped from your own discs. No games or system files are included.</small></span></div>
      <a class="row" href="https://github.com/coye2/ube" target="_blank" rel="noopener"><span class="tx"><b>Source code</b><small>github.com/coye2/ube</small></span></a>
      <a class="row" href="LICENSE" target="_blank"><span class="tx"><b>Licenses</b><small>Ube and its emulator core are GPLv2+, built on Dolphin and wasm-dolphin. The 7z unpacker is 7-Zip (LGPL).</small></span></a>
    </div>`;
  page.querySelector('#res').onchange = (e) => S.setSettings({ resolution: e.target.value });
  page.querySelector('#ajit').onchange = (e) => S.setSettings({ asyncJit: e.target.checked });
  page.querySelector('#jitOn').onchange = (e) => S.setSettings({ jitAlwaysOn: e.target.checked });
  page.querySelector('#jitc').onchange = (e) => S.setSettings({ jitCache: e.target.checked });
  page.querySelector('#clearJit').onclick = async () => { await clearJitCache(); toast('Saved speed-ups cleared'); };
  page.querySelector('#copyReport').onclick = async () => {
    const r = lastReport();
    if (!r) return toast('No report yet. Play a game first.');
    try { await navigator.clipboard.writeText(r); toast('Report copied. Paste it to Claude.'); } catch { toast('Couldn’t copy'); }
  };
  page.querySelector('#snd').onchange = (e) => S.setSettings({ soundEngine: e.target.value });
  page.querySelector('#lay').onchange = (e) => S.setSettings({ layout: e.target.value });
  page.querySelector('#view').onchange = (e) => S.setSettings({ view: e.target.value });
  page.querySelector('#ren').onchange = (e) => S.setSettings({ renderer: e.target.value });
  page.querySelector('#spd').onchange = (e) => S.setSettings({ speed: e.target.value });
  page.querySelector('#pic').onchange = (e) => S.setSettings({ picture: e.target.value });
  page.querySelector('#oc').onchange = (e) => S.setSettings({ cpuClock: e.target.value });
  page.querySelector('#hud').onchange = (e) => S.setSettings({ showHud: e.target.checked });
}

/* ---------- Start ---------- */
show((location.hash.slice(1) in TITLES) ? location.hash.slice(1) : 'library');
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
