// SPDX-License-Identifier: GPL-2.0-or-later
// gc-webgpu: the Web Worker that hosts the Emscripten runtime of the Dolphin core.
// It never blocks: Dolphin's own threads run in further workers and call back here for file access.
// Dropped files are mounted with WORKERFS, so disc images are read from disk on demand
// (File.slice + FileReaderSync) instead of being copied into WebAssembly memory.
import createDolphin from './dolphin.js';
import { restoreMemoryCard } from './memory-card.js';
import { isStateFile, openStateOperation, stateDirectory, stateFileIO } from './state-files.js';
import { CORE_STATE, HOST_ALIVE } from './shared.js';

let M = null;
let mountCount = 0;
let lastMount = null;
let waitForCardWrites = async () => {};
let pendingBoots = 0;

// Ube change: hot code memory. The translator reports the blocks it translated (address + instruction hash,
// as hex); they are kept per game in IndexedDB and written to /user/ube-hot.bin before the next boot, so those
// blocks are translated the first time they run. ?hot=0 turns it off; ?hot=reset forgets every game's list.
let hotGame = '';
const HOT_MAX = 40000 * 8;
function hotDb() {
  return new Promise((res, rej) => {
    const r = self.indexedDB.open('ube-hot', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('lists');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function hotGet(id) {
  const db = await hotDb();
  return new Promise((res) => { const g = db.transaction('lists').objectStore('lists').get(id); g.onsuccess = () => res(g.result || null); g.onerror = () => res(null); });
}
async function hotAdd(id, hex) {
  if (!id || !hex) return;
  const add = new Uint8Array(hex.length / 2);
  for (let i = 0; i < add.length; i++) add[i] = parseInt(hex.substr(i * 2, 2), 16);
  // stored as little-endian u64s, the layout the core reads
  const le = new Uint8Array(add.length);
  for (let i = 0; i < add.length; i += 8) for (let b = 0; b < 8; b++) le[i + b] = add[i + 7 - b];
  const old = await hotGet(id);
  const merged = new Uint8Array(Math.min(HOT_MAX, (old?.byteLength || 0) + le.length));
  if (old) merged.set(new Uint8Array(old).subarray(0, merged.length));
  merged.set(le.subarray(0, merged.length - (old?.byteLength || 0)), old?.byteLength || 0);
  const db = await hotDb();
  db.transaction('lists', 'readwrite').objectStore('lists').put(merged.buffer, id);
}
async function hotPrepare(id) {
  try { M.FS.unlink('/user/ube-hot.bin'); } catch (err) {}
  hotGame = id;
  if (!id || q.get('hot') === '0') return 0;
  try {
    if (q.get('hot') === 'reset') { const db = await hotDb(); db.transaction('lists', 'readwrite').objectStore('lists').clear(); return 0; }
    const list = await hotGet(id);
    if (!list) return 0;
    try { M.FS.mkdirTree('/user'); } catch (err) {}
    M.FS.writeFile('/user/ube-hot.bin', new Uint8Array(list));
    return list.byteLength / 8;
  } catch (err) { return 0; }
}
const post = (m, transfer) => self.postMessage(m, transfer || []);
// Ube change: a heartbeat with disc-read counters (web/dolphin.js counts WORKERFS reads). If this worker is stuck
// (for example inside a disc read), the heartbeats stop, which the page reports.
setInterval(() => { const d = globalThis.ubeDisc; post({ t: 'hb', d: d ? { reads: d.reads, bytes: d.bytes, busyMs: d.busy ? Math.round(performance.now() - d.busy) : 0, maxMs: Math.round(d.maxMs) } : null }); if (d) d.maxMs = 0; }, 1000);

function command(text) {
  const p = M.stringToNewUTF8(text);
  M._gc_command(p);
  M._free(p);
}

// Wait until StopCore has flushed the emulated card and destroyed the card
// device. Its final file closes can schedule additional IndexedDB writes.
async function stopAndFlush(id) {
  try {
    const read = offset => Atomics.load(new Uint32Array(M.wasmMemory.buffer), (M._gc_shared() + offset) >> 2);
    command('stop');
    const deadline = Date.now() + 8000;
    const waitUntil = async condition => {
      while (!condition()) {
        if (Date.now() >= deadline) throw new Error('the emulator did not stop in time');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    };
    // A boot can be queued while CORE_STATE still says "no game". Wait for
    // the boot receipt, then for a fresh host sample and the stopped state.
    await waitUntil(() => pendingBoots === 0);
    const hostBefore = read(HOST_ALIVE);
    const nextSample = Date.now() + 300;   // host publishes CORE_STATE every 250ms
    await waitUntil(() => Date.now() >= nextSample &&
      ((read(HOST_ALIVE) - hostBefore) >>> 0) >= 2 && read(CORE_STATE) === 100);
    await waitForCardWrites();
    post({ t: 'fsdata', id, data: null });
  } catch (error) {
    post({ t: 'fsdata', id, data: error?.message || String(error) });
  }
}

let snapshot = null;
let snapshotPoisoned = false;
async function endSnapshot(error) {
  const op = snapshot;
  if (!op || op.ending) return;
  op.ending = true;
  clearTimeout(op.deadline);
  let size = 0;
  try { if (!error && op.mode === 'save') size = op.files.handles[0].getSize(); }
  catch (e) { error = e?.message || String(e); }
  try { await op.files?.finish(!error); }
  catch (e) { error ||= e?.message || String(e); }
  snapshot = null;
  post({ t: 'fsdata', id: op.id, data: { ok: !error, error, size } });
}

async function beginSnapshot({ id, mode, path }) {
  if (snapshot || snapshotPoisoned) {
    post({ t: 'fsdata', id, data: { ok: false, error: snapshotPoisoned ?
      'Reopen the game before using toolbar snapshots again.' : 'A snapshot is already in progress.' } });
    return;
  }
  const op = snapshot = { id, mode };
  try {
    const directory = await stateDirectory();
    op.files = await openStateOperation(directory, mode, path);
    op.io = stateFileIO(op.files.handles, () => new Uint8Array(M.wasmMemory.buffer));
    op.deadline = setTimeout(() => {
      snapshotPoisoned = true;
      endSnapshot('The emulator stopped responding while handling the snapshot.');
    }, 60000);
    command(mode === 'save' ? 'web-save-state' : 'web-load-state');
  } catch (e) {
    endSnapshot(e?.message || String(e));
  }
}

function unmountLast() {
  if (!lastMount) return;
  try { M.FS.unmount(lastMount); M.FS.rmdir(lastMount); } catch (e) { /* still open: leave it */ }
  lastMount = null;
}

// Ube change: Dolphin's free replacement GameCube fonts (Data/Sys/GC in Dolphin; see web/sys/GC/font-licenses.txt).
// Games that draw text with the console's built-in font (e.g. The SpongeBob SquarePants Movie) need them; they are
// written into Dolphin's Sys folder before a game boots.
let ubeFonts = null;
function ubeEnsureFonts() {
  return (ubeFonts ||= Promise.all(['font_western.bin', 'font_japanese.bin'].map(async (n) => {
    const r = await fetch(new URL('/web/sys/GC/' + n, self.location.origin));
    if (!r.ok) throw new Error(n + ' ' + r.status);
    const b = new Uint8Array(await r.arrayBuffer());
    try { M.FS.mkdirTree('/dolphin-data/Sys/GC'); } catch (err) {}
    M.FS.writeFile('/dolphin-data/Sys/GC/' + n, b);
  })).catch((err) => post({ t: 'log', s: '[ube] fonts not loaded: ' + err })));
}
// Ube change: Dolphin's per-game settings (Data/Sys/GameSettings in Dolphin: fixes such as "single core for this
// game" or "needed for FMVs"). The build has no Sys folder, so before each boot the files Dolphin would look for
// (<first letter>.ini, <3 letters>.ini, <ID>.ini, <ID>r<revision>.ini) are fetched and written; missing ones are skipped.
async function ubeGameSettings(file) {
  try {
    const h = new Uint8Array(new FileReaderSync().readAsArrayBuffer(file.slice(0, 8)));
    const id = String.fromCharCode(...h.slice(0, 6));
    if (!/^[A-Z0-9]{6}$/.test(id)) return;
    const names = [id[0] + '.ini', id.slice(0, 3) + '.ini', id + '.ini', id + 'r' + h[7] + '.ini'];
    try { M.FS.mkdirTree('/dolphin-data/Sys/GameSettings'); } catch (err) {}
    const got = [];
    await Promise.all(names.map(async (n) => {
      const r = await fetch(new URL('/web/sys/GameSettings/' + n, self.location.origin));
      if (!r.ok) return;
      M.FS.writeFile('/dolphin-data/Sys/GameSettings/' + n, new Uint8Array(await r.arrayBuffer()));
      got.push(n);
    }));
    if (got.length) post({ t: 'log', s: '[ube] Dolphin game settings: ' + got.sort().join(', ') });
  } catch (err) { post({ t: 'log', s: '[ube] game settings not loaded: ' + err }); }
}
self.onmessage = (e) => {
  if (e.data?.t === 'file' && !e.data.fontsReady) {   // fonts and game settings first, then the boot
    const d = e.data;
    Promise.all([ubeEnsureFonts(), ubeGameSettings(d.file)]).then(() => self.onmessage({ data: { ...d, fontsReady: true } }));
    return;
  }
  const m = e.data;
  if (!M) return;
  if (m.t === 'cmd') {
    command(m.text);
  } else if (m.t === 'disk-state') {
    beginSnapshot(m);
  } else if (m.t === 'disk-remove') {
    if (isStateFile(m.path)) stateDirectory().then(dir => dir.removeEntry(m.path)).catch(() => {});
  } else if (m.t === 'stop-and-flush') {
    stopAndFlush(m.id);
  } else if (m.t === 'fsread') {            // hand a file from the emulator's file system to the page (save states)
    let data = null;
    try { data = M.FS.readFile(m.path); } catch (err) {}
    post({ t: 'fsdata', id: m.id, data });
  } else if (m.t === 'fswrite') {
    M.FS.writeFile(m.path, new Uint8Array(m.data));
    post({ t: 'fsdata', id: m.id, data: null });
  } else if (m.t === 'fsrm') {
    try { M.FS.unlink(m.path); } catch (err) {}
    post({ t: 'fsdata', id: m.id, data: null });
  } else if (m.t === 'file') {            // a File/Blob from drag-and-drop or the file picker
    command('stop');
    const dir = '/drop' + (mountCount++);
    M.FS.mkdir(dir);
    // 'stop' is queued and handled before 'boot', so the previous image is closed by then; the old
    // mount itself is only removed on the drop after next to stay clear of that race.
    const old = lastMount;
    M.FS.mount(M.WORKERFS, { blobs: [{ name: m.name, data: m.file }] }, dir);
    lastMount = dir;
    // Ube change: per-game Dolphin settings (e.g. CPU clock) as a game INI, which Dolphin layers over the base
    // config at boot. The disc's first 6 bytes are its game ID.
    let gameId = '';
    try { gameId = new TextDecoder().decode(new FileReaderSync().readAsArrayBuffer(m.file.slice(0, 6))).replace(/[^A-Z0-9]/g, ''); } catch (err) {}
    if (gameId.length !== 6) gameId = '';
    if (m.ini) {
      try {
        const id = gameId;
        if (id.length === 6) {
          try { M.FS.mkdirTree('/user/GameSettings'); } catch (err) {}
          M.FS.writeFile('/user/GameSettings/' + id + '.ini', m.ini);
          post({ t: 'log', s: `[ube] game settings for ${id}: ${m.ini.replace(/\n/g, '; ')}` });
        }
      } catch (err) { post({ t: 'log', s: '[ube] could not write game settings: ' + err }); }
    }
    pendingBoots++;
    hotPrepare(gameId).then((n) => {
      if (n) post({ t: 'log', s: `[ube] hot code memory: ${n} blocks from earlier runs of ${gameId}` });
      command('boot ' + dir + '/' + m.name);
    });
    if (old) setTimeout(() => { try { M.FS.unmount(old); M.FS.rmdir(old); } catch (err) {} }, 3000);
  }
};

// The page picks the memory size (phones get less); it can still grow up to 1 GiB if a game needs it.
// Safari on iPhone reserves a shared memory's whole maximum up front and kills the tab if that is too
// much, so phones get a fixed size (maximum = initial, no growth).
const q = new URL(self.location.href).searchParams;
const memMiB = Math.max(320, Math.min(1024, +q.get('mem') || 640));
const maxMiB = q.get('grow') === '0' ? memMiB : 1024;
const wasmMemory = new WebAssembly.Memory({ initial: memMiB * 16, maximum: maxMiB * 16, shared: true });

post({ t: 'log', s: `[startup] shared memory ${memMiB} MiB (max ${maxMiB}) created; loading the emulator…` });
createDolphin({
  wasmMemory,
  print: (s) => post({ t: 'log', s }),
  printErr: (s) => post({ t: 'log', s, err: true }),
  onStateIO: (...args) => {
    const op = snapshot;
    if (!op?.io || op.ending) return 0;
    try { return op.io(...args); }
    catch (e) { op.ioError = e?.message || String(e); return 0; }
  },
  onNotify: (kind, text) => {
    if (kind === 'web-state-ok' || kind === 'web-state-error') {
      endSnapshot(kind === 'web-state-ok' ? undefined : snapshot?.ioError || text);
      return;
    }
    if (kind === 'hot') { hotAdd(hotGame, text).catch(() => {}); return; }
    if (pendingBoots > 0 && (kind === 'booted' || kind === 'error')) pendingBoots--;
    post({ t: 'notify', kind, text });
  },
  onAbort: (what) => {
    if (snapshot) {
      snapshotPoisoned = true;
      endSnapshot('The emulator stopped while handling the snapshot. The previous slot was not changed.');
    }
    post({ t: 'log', s: 'ABORT ' + what + '\n' + new Error().stack, err: true });
  },
}).then(async (mod) => {
  const failed = (error) => post({ t: 'card-error', s: error?.message || String(error) });
  try {
    waitForCardWrites = await restoreMemoryCard(mod.FS, self.indexedDB, {
      writable: q.get('cardWriter') !== '0',
      saved: () => post({ t: 'card-saved' }),
      failed,
    });
  } catch (error) {
    failed(error);
  }
  M = mod;
  post({ t: 'log', s: '[startup] emulator loaded' });
  post({ t: 'memory', buffer: M.wasmMemory.buffer, shared: M._gc_shared(), audio: M._gc_audio() });
}).catch((err) => post({ t: 'fatal', s: String(err && err.stack || err) }));
