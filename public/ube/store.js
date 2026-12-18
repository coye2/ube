// Ube's storage: game files in the Origin Private File System (OPFS: on the phone, private to Ube), the list of games,
// settings and control profiles in localStorage, and save states in IndexedDB.

const GAMES_KEY = 'ube.games';
const SETTINGS_KEY = 'ube.settings';
const PROFILES_KEY = 'ube.profiles';

const read = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const write = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or blocked */ } };

/** Disc formats the emulator core opens directly. */
export const DISC_EXTS = ['iso', 'gcm', 'ciso', 'gcz', 'rvz', 'wia', 'wbfs', 'dol', 'elf'];
/** Archives Ube unpacks first. */
export const ARCHIVE_EXTS = ['7z'];
export const extOf = (name) => (String(name).match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
export const isAccepted = (name) => DISC_EXTS.includes(extOf(name)) || ARCHIVE_EXTS.includes(extOf(name));

/* ---------- Settings ---------- */
export const DEFAULT_SETTINGS = Object.freeze({
  resolution: 'full',     // full | 0.75 | half  (the core's "present" scale)
  renderer: 'auto',       // auto (per-game profile) | software | wgpu
  layout: 'tour',         // tour: game fills the screen, see-through controls on top | split: game above, pad below
  view: 'fit',            // tour view: fit (whole picture) | zoom (fills the height, crops the sides)
  picture: '1',           // the core's fastsw: 0 sharp (slowest) | 1 balanced | 3 fast
  cpuClock: '1',          // the core's oc: emulated CPU clock (lower is faster on slow phones)
  speed: '1',             // 1 | unlimited
  showHud: true,
  controlsOpacity: 1,
  stickRadius: 66,
  vibrate: true,
});
export const getSettings = () => ({ ...DEFAULT_SETTINGS, ...read(SETTINGS_KEY, {}) });
export const setSettings = (patch) => { const next = { ...getSettings(), ...patch }; write(SETTINGS_KEY, next); return next; };

/* ---------- Control profiles (per game, with a default) ---------- */
export const GESTURES = Object.freeze([
  ['tap', 'Tap'],
  ['hold', 'Touch and hold'],
  ['swipe', 'Swipe (any way)'],
  ['swipeUp', 'Swipe up'],
  ['swipeDown', 'Swipe down'],
  ['twoFinger', 'Two-finger drag'],
]);
export const ACTIONS = Object.freeze([
  ['A', 'A'], ['B', 'B'], ['X', 'X'], ['Y', 'Y'], ['Z', 'Z'], ['L', 'L'], ['R', 'R'], ['START', 'Start'],
  ['D_UP', 'D-pad up'], ['D_DOWN', 'D-pad down'], ['none', 'Nothing'],
]);
export const TWO_FINGER = Object.freeze([['cstick', 'C-stick (camera)'], ['dpad', 'D-pad'], ['none', 'Nothing']]);
export const DEFAULT_PROFILE = Object.freeze({ tap: 'A', hold: 'A', swipe: 'B', swipeUp: 'same', swipeDown: 'same', twoFinger: 'cstick' });
export function getProfile(gameKey) {
  const all = read(PROFILES_KEY, {});
  return { ...DEFAULT_PROFILE, ...(all.default || {}), ...(gameKey ? all[gameKey] || {} : {}) };
}
export function hasOwnProfile(gameKey) { return !!(gameKey && read(PROFILES_KEY, {})[gameKey]); }
export function saveProfile(gameKey, profile) {
  const all = read(PROFILES_KEY, {});
  all[gameKey || 'default'] = profile;
  write(PROFILES_KEY, all);
}
export function clearProfile(gameKey) { const all = read(PROFILES_KEY, {}); delete all[gameKey]; write(PROFILES_KEY, all); }

/* ---------- The game list ---------- */
export const listGames = () => read(GAMES_KEY, []).sort((a, b) => (b.lastPlayed || b.added || 0) - (a.lastPlayed || a.added || 0));
export const getGame = (id) => read(GAMES_KEY, []).find((g) => g.id === id) || null;
export function putGame(game) {
  const all = read(GAMES_KEY, []).filter((g) => g.id !== game.id);
  all.push(game);
  write(GAMES_KEY, all);
  return game;
}
export function updateGame(id, patch) { const g = getGame(id); if (!g) return null; return putGame({ ...g, ...patch }); }

/** A readable title from a file name: drops the extension, region tags and dots. */
export function titleFromName(name) {
  return String(name).replace(/\.[a-z0-9]+$/i, '').replace(/[._]+/g, ' ').replace(/\s*[[(][^\])]*[\])]/g, '').replace(/\s{2,}/g, ' ').trim() || 'My game';
}

/** Two colors from the title, so every game gets its own cover (no box art ships with Ube). */
export function coverColors(seed) {
  let h = 0;
  for (const ch of String(seed)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = h % 360;
  return [`hsl(${hue} 62% 52%)`, `hsl(${(hue + 40) % 360} 55% 18%)`];
}

/* ---------- OPFS ---------- */
export const opfsAvailable = () => !!navigator.storage?.getDirectory;
async function gamesDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('games', { create: true });
}
export async function gameFile(game) {
  const dir = await gamesDir();
  const handle = await dir.getFileHandle(game.file);
  return handle.getFile();
}
export async function deleteGame(id) {
  const g = getGame(id);
  if (g) { try { (await gamesDir()).removeEntry(g.file); } catch { /* already gone */ } }
  write(GAMES_KEY, read(GAMES_KEY, []).filter((x) => x.id !== id));
  await deleteStates(g?.key || id);
}
export async function storageInfo() {
  try { const e = await navigator.storage.estimate(); return { used: e.usage || 0, quota: e.quota || 0 }; } catch { return { used: 0, quota: 0 }; }
}
export async function askPersistent() { try { return await navigator.storage?.persist?.(); } catch { return false; } }

/* ---------- Save states (IndexedDB) ---------- */
let dbp = null;
function db() {
  dbp ??= new Promise((resolve, reject) => {
    const r = indexedDB.open('ube', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('states');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}
const tx = async (mode, fn) => {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction('states', mode); const s = t.objectStore('states');
    const req = fn(s);
    t.oncomplete = () => resolve(req?.result); t.onerror = () => reject(t.error);
  });
};
export const stateKey = (gameKey, slot) => `${gameKey}:${slot}`;
export const putState = (gameKey, slot, value) => tx('readwrite', (s) => s.put({ ...value, gameKey, slot, at: Date.now() }, stateKey(gameKey, slot)));
export const getState = (gameKey, slot) => tx('readonly', (s) => s.get(stateKey(gameKey, slot)));
export async function listStates(gameKey) {
  const all = await tx('readonly', (s) => s.getAll());
  return (all || []).filter((x) => !gameKey || x.gameKey === gameKey).sort((a, b) => b.at - a.at);
}
export async function deleteStates(gameKey) {
  const keys = await tx('readonly', (s) => s.getAllKeys());
  for (const k of keys || []) if (String(k).startsWith(`${gameKey}:`)) await tx('readwrite', (s) => s.delete(k));
}
export const deleteState = (gameKey, slot) => tx('readwrite', (s) => s.delete(stateKey(gameKey, slot)));

/* ---------- Export / import of saves ---------- */
const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export async function exportSaves(gameKey) {
  const states = await listStates(gameKey);
  return JSON.stringify({
    ube: 1, exported: new Date().toISOString(),
    profiles: read(PROFILES_KEY, {}),
    states: states.map((s) => ({ ...s, bytes: s.bytes ? b64(new Uint8Array(s.bytes)) : null })),
  });
}
export async function importSaves(text) {
  const data = JSON.parse(text);
  if (data?.ube !== 1) throw new Error('That file isn’t an Ube saves file.');
  let n = 0;
  for (const s of data.states || []) {
    if (!s.gameKey || s.slot == null || !s.bytes) continue;
    await tx('readwrite', (st) => st.put({ ...s, bytes: unb64(s.bytes).buffer }, stateKey(s.gameKey, s.slot)));
    n++;
  }
  if (data.profiles) write(PROFILES_KEY, { ...read(PROFILES_KEY, {}), ...data.profiles });
  return n;
}

export const formatBytes = (n) => n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;
export function formatPlayTime(ms) {
  const m = Math.round((ms || 0) / 60000);
  return m < 1 ? 'Just started' : m < 60 ? `${m} min played` : `${Math.floor(m / 60)} h ${m % 60} min played`;
}
export function ago(t) {
  if (!t) return 'Never played';
  const s = (Date.now() - t) / 1000;
  if (s < 90) return 'Played just now';
  if (s < 3600) return `Played ${Math.round(s / 60)} min ago`;
  if (s < 86400) return `Played ${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? 'Played yesterday' : d < 7 ? `Played ${d} days ago` : `Played ${new Date(t).toLocaleDateString()}`;
}
