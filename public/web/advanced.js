// Ube: the Advanced settings menu. Every emulator option and hack in one place, for all games or for one game.
// Values are kept in this browser (localStorage 'ube-adv'); main.js reads them through ubeAdv.value/ini/jitoff
// when a game starts, so most changes apply on the next start (the menu offers a restart).
// Address parameters (?jitoff=, ?oc=, ?ini=) and Ube Lab still win over these, for testing.

const KEY = 'ube-adv';
const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; } };
const store = (s) => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {} };

// kind: 'bool' (on/off), 'choice' (values), 'range'. ini: Dolphin setting it writes ([Section] Key), with the value
// it writes when on; def: Dolphin's default, so "default" writes nothing. note: one plain line shown under it.
export const OPTIONS = [
  { group: 'Speed' },
  { id: 'chain', label: 'Fast code linking', kind: 'bool', def: null, note: 'Jumps straight between translated code. Big speed-up; was off on iPhone because older Safari crashed with it. Try it.' },
  { id: 'hot', label: 'Hot code memory', kind: 'bool', def: true, note: 'Remembers each game\u2019s code so it is fast from the start next time.' },
  { id: 'pipes', label: 'Graphics pipeline memory', kind: 'bool', def: true, note: 'Prepares each game\u2019s graphics states ahead of time: fewer hitches.' },
  { id: 'autoclock', label: 'Automatic CPU clock', kind: 'bool', def: true, note: 'If a game runs slow, Ube lowers its emulated CPU clock a step on the next start (not below 50%). Most games keep their frame rate and run faster.' },
  { id: 'oc', label: 'CPU clock', kind: 'range', min: 50, max: 200, step: 5, def: 100, unit: '%', note: 'Set it yourself to turn the automatic clock off for this scope. Below 100% is lighter for the phone; a game that needs the full CPU then slows down in-game.' },
  { id: 'fastdisc', label: 'Fast disc loading', kind: 'bool', def: false, ini: ['Core', 'FastDiscSpeed', 'True', 'False'], note: 'Shorter loading screens. A few games need real disc timing.' },
  { id: 'syncgpu', label: 'Sync graphics thread', kind: 'bool', def: false, ini: ['Core', 'SyncGPU', 'True', 'False'], note: 'Keeps the graphics thread in step with the CPU. Fixes some freezes and glitches, costs speed.' },
  { group: 'Graphics hacks' },
  { id: 'efbaccess', label: 'CPU reads of the picture', kind: 'bool', def: true, ini: ['Video_Hacks', 'EFBAccessEnable', 'True', 'False'], note: 'Needed by games that read what they drew (some menus, videos, lens flares). Off is faster.' },
  { id: 'efbtex', label: 'Keep picture copies on the GPU', kind: 'bool', def: true, ini: ['Video_Hacks', 'EFBToTextureEnable', 'True', 'False'], note: 'Faster. Turn off if effects that reuse the screen look wrong.' },
  { id: 'xfbtex', label: 'Keep frames on the GPU', kind: 'bool', def: true, ini: ['Video_Hacks', 'XFBToTextureEnable', 'True', 'False'], note: 'Faster. Turn off if videos or transitions show the wrong picture.' },
  { id: 'immxfb', label: 'Show frames immediately', kind: 'bool', def: false, ini: ['Video_Hacks', 'ImmediateXFBEnable', 'True', 'False'], note: 'Less input lag; breaks games that draw the same frame twice.' },
  { id: 'skipdup', label: 'Skip duplicate frames', kind: 'bool', def: true, ini: ['Video_Hacks', 'SkipDuplicateXFBs', 'True', 'False'], note: 'Saves work in 30 fps games.' },
  { id: 'defercopy', label: 'Defer picture copies', kind: 'bool', def: true, ini: ['Video_Hacks', 'DeferEFBCopies', 'True', 'False'], note: 'Faster; turn off if something flickers.' },
  { id: 'formatchg', label: 'Picture format changes', kind: 'bool', def: false, ini: ['Video_Hacks', 'EFBEmulateFormatChanges', 'True', 'False'], note: 'Needed by a few games for correct colours or fades.' },
  { id: 'bbox', label: 'Bounding box', kind: 'bool', def: false, ini: ['Video_Settings', 'BBoxEnable', 'True', 'False'], note: 'Needed by Paper Mario and a few others. Slower.' },
  { group: 'Saving' },
  { id: 'autosave', label: 'Autosave', kind: 'bool', def: true, note: 'Saves to a hidden slot when you leave Ube and every few minutes, so a crash or a killed tab can resume.' },
  { id: 'autosaveMin', label: 'Autosave every', kind: 'range', min: 2, max: 15, step: 1, def: 5, unit: ' min', note: 'Each autosave pauses the game for a moment.' },
  { group: 'System' },
  { id: 'mmu', label: 'Full memory management', kind: 'bool', def: false, ini: ['Core', 'MMU', 'True', 'False'], note: 'Needed by a few games (e.g. Star Wars Rogue Squadron). Much slower.' },
  { id: 'progressive', label: 'Progressive scan', kind: 'bool', def: false, ini: ['Display', 'ProgressiveScan', 'True', 'False'], note: 'Sharper picture in games that support 480p.' },
  { id: 'pal60', label: 'PAL games at 60 Hz', kind: 'bool', def: true, ini: ['Core', 'PAL60', 'True', 'False'], note: 'European discs run at 60 Hz when they allow it.' },
];

// the header's own controls, shown here too so everything is in one place
const MIRRORS = [
  { el: 'renderer', label: 'Picture' }, { el: 'ir', label: 'Sharpness' }, { el: 'cpu', label: 'CPU engine' },
  { el: 'dual', label: 'Graphics on its own thread' }, { el: 'uncap', label: 'No speed limit' },
];

const state = load();
state.global ||= {}; state.games ||= {};
let game = null, scopeGame = false, onRestart = null, chainDefault = true;

function effective() { return { ...state.global, ...(game && state.games[game] || {}) }; }
function bucket() { return scopeGame && game ? (state.games[game] ||= {}) : state.global; }

export const ubeAdv = {
  setGame(name) { game = name || null; scopeGame = !!(game && state.games[game] && Object.keys(state.games[game]).length); render(); },
  onRestart(fn) { onRestart = fn; },
  setChainDefault(on) { chainDefault = !!on; render(); },
  // a value for main.js: undefined when not set (main.js then uses its own default)
  value(id) { const v = effective()[id]; return v === undefined || v === null ? undefined : v; },
  // Dolphin INI lines for the options that are set and differ from Dolphin's default
  ini() {
    const e = effective(), sec = {};
    for (const o of OPTIONS) {
      if (!o.ini || e[o.id] === undefined || e[o.id] === null) continue;
      (sec[o.ini[0]] ||= []).push(`${o.ini[1]} = ${e[o.id] ? o.ini[2] : o.ini[3]}`);
    }
    const lines = [];
    for (const [s, l] of Object.entries(sec)) lines.push(`[${s}]`, ...l);
    return lines;
  },
  // translator switches (the core's jitoff bits): 2 = no block linking, 65536 = no hot code memory
  jitoff(base) {
    let j = base; const e = effective();
    if (e.chain === true) j &= ~2; else if (e.chain === false) j |= 2;
    if (e.hot === false) j |= 65536;
    return j;
  },
  summary() { return effective(); },
};

// ---- the menu ----
let root = null, dirty = false;
const h = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function row(o, e) {
  const v = e[o.id];
  if (o.kind === 'bool') {
    const on = v === undefined || v === null ? (o.id === 'chain' ? chainDefault : (o.def ?? false)) : v;
    return `<label class="adv-row"><span><b>${h(o.label)}</b><small>${h(o.note)}${v === undefined || v === null ? '' : ' <em>(changed)</em>'}</small></span>
      <input type="checkbox" role="switch" data-id="${o.id}" ${on ? 'checked' : ''}></label>`;
  }
  const val = v ?? o.def;
  return `<label class="adv-row adv-range"><span><b>${h(o.label)} <output>${val}${o.unit || ''}</output></b><small>${h(o.note)}</small></span>
    <input type="range" data-id="${o.id}" data-unit="${o.unit || ''}" min="${o.min}" max="${o.max}" step="${o.step}" value="${val}"></label>`;
}

function render() {
  if (!root) return;
  const e = scopeGame ? { ...(state.games[game] || {}) } : { ...state.global };
  const mirrors = MIRRORS.map((m) => {
    const src = document.getElementById(m.el); if (!src) return '';
    if (src.type === 'checkbox') return `<label class="adv-row"><span><b>${h(m.label)}</b></span><input type="checkbox" role="switch" data-mirror="${m.el}" ${src.checked ? 'checked' : ''}></label>`;
    return `<label class="adv-row"><span><b>${h(m.label)}</b></span><select data-mirror="${m.el}">${[...src.options].map((op) => `<option value="${h(op.value)}" ${op.selected ? 'selected' : ''}>${h(op.textContent)}</option>`).join('')}</select></label>`;
  }).join('');
  let body = '';
  for (const o of OPTIONS) body += o.group ? `<h3 class="adv-group">${h(o.group)}</h3>` : row(o, e);
  root.innerHTML = `
    <div class="adv-scope" role="radiogroup" aria-label="Apply to">
      <button type="button" data-scope="all" class="${scopeGame ? '' : 'on'}">All games</button>
      <button type="button" data-scope="game" class="${scopeGame ? 'on' : ''}" ${game ? '' : 'disabled'}>${game ? 'This game only' : 'This game (start one)'}</button>
    </div>
    <h3 class="adv-group">Basics</h3>${mirrors}${body}
    <h3 class="adv-group">Reset</h3>
    <div class="adv-buttons">
      <button type="button" data-act="defaults">Back to defaults${scopeGame ? ' (this game)' : ''}</button>
      <button type="button" data-act="forget-pipes">Forget graphics memory</button>
      <button type="button" data-act="forget-hot">Forget code memory</button>
      <button type="button" data-act="forget-compat">Forget compatibility fixes</button>
    </div>
    <p class="adv-apply" ${dirty ? '' : 'hidden'}>Changes apply when the game restarts. <button type="button" data-act="restart">Restart game</button></p>`;
}

function changed() { store(state); dirty = true; render(); }

export function mountAdvanced(container) {
  root = container;
  root.addEventListener('change', (ev) => {
    const t = ev.target;
    if (t.dataset.mirror) {
      const src = document.getElementById(t.dataset.mirror);
      if (src.type === 'checkbox') src.checked = t.checked; else src.value = t.value;
      src.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    const id = t.dataset.id; if (!id) return;
    const o = OPTIONS.find((x) => x.id === id), b = bucket();
    const v = o.kind === 'bool' ? t.checked : Number(t.value);
    if (o.kind !== 'bool' ? v === o.def && !scopeGame : (o.def !== null && v === o.def && !scopeGame)) delete b[id]; else b[id] = v;
    changed();
  });
  root.addEventListener('input', (ev) => { const t = ev.target; if (t.type === 'range') t.closest('label').querySelector('output').textContent = t.value + (t.dataset.unit || ''); });
  root.addEventListener('click', async (ev) => {
    const b = ev.target.closest('button'); if (!b) return;
    if (b.dataset.scope) { scopeGame = b.dataset.scope === 'game' && !!game; render(); return; }
    const act = b.dataset.act;
    if (act === 'defaults') { if (scopeGame && game) delete state.games[game]; else state.global = {}; changed(); }
    if (act === 'forget-pipes') { indexedDB.deleteDatabase('ube-pipes'); b.textContent = 'Graphics memory cleared'; }
    if (act === 'forget-hot') { indexedDB.deleteDatabase('ube-hot'); b.textContent = 'Code memory cleared'; }
    if (act === 'forget-compat') { try { localStorage.removeItem('ube-compat3'); } catch {} b.textContent = 'Compatibility fixes cleared'; }
    if (act === 'restart') { dirty = false; render(); onRestart?.(); }
  });
  render();
}
