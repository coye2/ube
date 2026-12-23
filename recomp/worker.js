// Compile worker: disc -> DOL -> wasm, then boot the game for a few seconds and report.
// With cross-origin isolation (shared memory) the game's OS threads each get a thread worker.
// Messages in: { file } (a picked game; it is also saved on the device for automatic runs) or { stored: true }.
import { extractDol, openDiscSync } from './src/disc.js';
import { Runtime } from './src/runtime.js';
import { setupLowMemory, runProbe, makeReport } from './src/boot.js';
import { runThreaded } from './src/threads.js';
import { exportCode, uploadFile } from './src/export.js';
import { phys, GXS_BASE, GXS_PAD, CARD_OFF, CARD_SIZE, ARAM_BASE } from './src/ppc.js';

const post = (m) => self.postMessage(m);
let diagRt = null;
// the SDK DVD library's state (addresses for GZLE01) and the drive's last commands, for "An error has occurred"
function dvdState(rt) {
  const r32 = (a) => rt.read32(a) >>> 0, hx = (v) => (v >>> 0).toString(16), out = {};
  const D = new Int32Array(rt.memory.buffer, GXS_BASE + 0x6fe000, 68), n = D[0], now = Math.round(performance.timeOrigin + performance.now()) % 1e9;
  out.lastCommands = []; for (let i = Math.max(0, n - 16); i < n; i++) { const k = (i & 15) * 4 + 4, w = D[k] >>> 0, t = w >>> 24, what = t === 0xc0 ? `done disr ${hx(w & 0xffff)} pimask ${hx(D[k + 1])}` : t === 0xac ? `ack ${hx(w & 0xffff)} (disr was ${hx(D[k + 1])}, pimask ${hx(D[k + 2])})` : `${hx(w)} @${hx(D[k + 1])} +${hx(D[k + 2])}`; out.lastCommands.push(`${what} ${now - D[k + 3]} ms ago`); }
  if (r32(0x80000000) !== 0x475a4c45) return out;   // 'GZLE'
  const ex = r32(0x803f7ad8);
  out.executing = hx(ex); if (ex >= 0x80000000 && ex < 0x81800000) out.block = { command: r32(ex + 8), state: r32(ex + 0xc) | 0, offset: hx(r32(ex + 0x10)), length: hx(r32(ex + 0x14)), callback: hx(r32(ex + 0x28)) };
  Object.assign(out, { fatal: r32(0x803f7af0), currCommand: r32(0x803f7af4), lastError: hx(r32(0x803f7b08)), cancelLastError: hx(r32(0x803f7b04)), retries: r32(0x803f7b0c), resetRequired: r32(0x803f7b10), lastState: hx(r32(0x803f7b1c)), lastStateLow: hx(r32(0x803f7a18)) });
  return out;
}
// enabled DSP voice blocks (JAudio DSPBuffer, 0x180 bytes) as hex, plus the first ARAM bytes of their sample data
function voiceDump(rt, tbl) {
  if (!tbl) return null; const out = [], hex = (a, n) => [...rt.u8.slice(phys(a), phys(a) + n)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const aram = new Uint8Array(rt.memory.buffer, ARAM_BASE, 0x1000000);
  for (let v = 0; v < 64 && out.length < 6; v++) { const o = tbl + v * 0x180; if (!rt.dv.getUint16(phys(o))) continue;
    const base = rt.dv.getUint32(phys(o + 0x118)) & 0xffffff;
    out.push({ v, head: hex(o, 0x20), mid: hex(o + 0x50, 0x20), tail: hex(o + 0x100, 0x20), aram: [...aram.subarray(base, base + 16)].map((b) => b.toString(16).padStart(2, '0')).join('') }); }
  return out;
}
const SECONDS = 20;
let padView = null;   // controller state shared with the game threads (see Hardware.pad)

async function storedGame() {
  const dir = await navigator.storage.getDirectory();
  try { return await (await dir.getFileHandle('game.bin')).getFile(); } catch { return null; }
}
// Copy the picked game into the origin's private storage (once), so later runs need no picking.
async function saveGame(file) {
  const dir = await navigator.storage.getDirectory();
  const old = await storedGame();
  if (old && old.size === file.size) return;
  await navigator.storage.persist?.();
  const h = await (await dir.getFileHandle('game.bin', { create: true })).createSyncAccessHandle();
  h.truncate(0);
  const step = 8 << 20;
  for (let off = 0; off < file.size; off += step) {
    h.write(new Uint8Array(await file.slice(off, off + step).arrayBuffer()), { at: off });
    if ((off / step) % 8 === 0) post({ saving: Math.round((100 * off) / file.size) });
  }
  h.flush(); h.close();
  post({ saving: 100 });
}

self.onmessage = async ({ data }) => {
  if (data.diag) {   // the page saw a black screen for a while: OS threads and where they wait, plus disc/audio counters
    try {
      const r = diagRt ? makeReport(diagRt, 'diag', 0) : null, H = diagRt ? new Int32Array(diagRt.memory.buffer, GXS_BASE + 0x6e0000, 16) : null;
      post({ diag: { why: data.diag, currentThread: diagRt ? (diagRt.read32(0x800000e4) >>> 0).toString(16) : null, threads: r?.threads ?? null,
        disc: H ? { commands: H[8], lastOffset: (H[9] >>> 0).toString(16), lastLength: H[10], lastCmd: (H[11] >>> 0).toString(16) } : null,
        dvdLib: diagRt ? dvdState(diagRt) : null,
        audio: H ? { mixPeak: H[12], streamOn: H[13], streamPos: ((H[14] >>> 0) * 4).toString(16), voices: voiceDump(diagRt, H[15] >>> 0) } : null } });
    } catch (e) { post({ diag: { error: String(e.message ?? e) } }); }
    return;
  }
  if (data.pad) { padView?.set(data.pad); return; }
  try {
    if (data.forget) { const dir = await navigator.storage.getDirectory(); await dir.removeEntry('game.bin').catch(() => {}); post({ forgotten: true }); return; }
    if (data.exportCode) {
      const f = await storedGame(); if (!f) { post({ exportError: 'No saved game' }); return; }
      const r = await exportCode(f, { post: (s) => post({ exportStatus: s }) });
      post({ exported: r }); return;
    }
    if (data.check) { const f = await storedGame(); post({ stored: f ? f.size : 0 }); return; }
    const file = data.file ?? await storedGame();
    if (!file) { post({ error: 'No game saved on this device yet. Pick one first.' }); return; }
    post({ status: 'Reading disc header…' });
    const readSlice = async (a, b) => new Uint8Array(await file.slice(a, b).arrayBuffer());
    const { id, name, format, dol, disc, header } = await extractDol(readSlice, file.size);
    post({ status: `Found ${name ?? 'DOL'} ${id ? '(' + id + ')' : ''} · ${format} · ${(dol.length / 1024).toFixed(0)} KB of code. Recompiling…`, id, name });
    const threads = !!self.crossOriginIsolated;
    const rt = new Runtime({ onUnimpl: () => {}, shared: threads });
    const info = rt.loadDolBytes(dol);
    let last = 0;
    const s = await rt.compileAllAsync([], { onProgress: (p) => {
      const now = Date.now(); if (now - last < 250 && p.done < p.total) return; last = now;
      post({ status: `Recompiling ${name ?? 'DOL'}… ${Math.round(100 * p.done / p.total)}% (${p.done.toLocaleString()} of ${p.total.toLocaleString()} functions, ${p.modules} modules)` });
    } });
    let probe = null;
    if (disc) {
      post({ status: data.play ? `Starting ${name}…` : `Booting ${name} for ${SECONDS} seconds${threads ? '' : ' (single thread: page is not cross-origin isolated)'}…` });
      await setupLowMemory(rt, disc, header);
      if (threads) {
        if (data.capture) rt.hw.gx.armCapture(data.captureAt ?? 900);
        padView = new Int32Array(rt.memory.buffer, GXS_BASE + GXS_PAD, 7); diagRt = rt;
        if (data.play) { rt.lean = true; rt.hw.lean = true;
          let sent = false; setInterval(() => {   // the game hit a fatal disc error ("An error has occurred"): report why, once
            if (sent || rt.read32(0x80000000) !== 0x475a4c45 || !rt.read32(0x803f7af0)) return; sent = true; self.onmessage({ data: { diag: 'dvd fatal error' } }); }, 3000); }   // lean hand-offs between thread workers (no diagnostic logs)
        // memory card A: one image per game, kept in this site's private storage and saved a few seconds after each write
        {
          const card = new Uint8Array(rt.memory.buffer, GXS_BASE + CARD_OFF, CARD_SIZE), dirty = new Int32Array(rt.memory.buffer, GXS_BASE + 0x9f40, 1);
          const dir = await navigator.storage.getDirectory(), name = `card-${id || 'game'}.raw`;
          try { const f = await (await dir.getFileHandle(name)).getFile(); card.set(new Uint8Array(await f.arrayBuffer()).subarray(0, CARD_SIZE)); }
          catch { card.fill(0xff); }   // a new, unformatted card: the game offers to format it
          const save = async () => { if (!Atomics.exchange(dirty, 0, 0)) return;
            const h = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle(); h.truncate(0); h.write(card.slice(), { at: 0 }); h.flush(); h.close(); };
          setInterval(() => save().catch(() => {}), 1000);
        }
        if (data.canvas) {   // on-screen renderer
          const gpu = new Worker(new URL('./gpu-worker.js', import.meta.url), { type: 'module' });
          gpu.onmessage = async ({ data: m }) => {
            if (!m.capture) { post({ gpu: m }); return; }
            try {
              post({ status: 'Sending one captured frame to your private storage…' });
              const gz = new Uint8Array(await new Response(new Blob([m.capture.ram]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
              await uploadFile(id, 'capture/fifo.bin', m.capture.fifo);
              await uploadFile(id, 'capture/gxstate.bin', m.capture.state);
              await uploadFile(id, 'capture/ram.gz', gz);
              post({ captured: true, status: `Playing ${name}` });
            } catch (e) { post({ gpu: { error: 'capture upload: ' + (e.message ?? e) } }); }
          };
          post({ audio: rt.memory });   // the page plays the AI DMA ring (src/audio.js) through an AudioWorklet
          gpu.postMessage({ memory: rt.memory, canvas: data.canvas, scale: data.scale ?? 0.5, captureHeavy: data.captureHeavy ?? 0 }, [data.canvas]);
        }
        probe = await runThreaded(rt, info.entry, { seconds: data.play ? 6 * 3600 : data.capture ? 90 : SECONDS, file, stopWhen: data.capture ? () => rt.hw.gx.cap[0] === 3 : null,
          spawn: () => new Worker(new URL('./thread-worker.js', import.meta.url), { type: 'module' }) });
      } else {
        const frs = new FileReaderSync();
        rt.hw.disc = openDiscSync((a, b) => new Uint8Array(frs.readAsArrayBuffer(file.slice(a, b))));
        probe = runProbe(rt, info.entry, { seconds: 5 });
      }
      probe.threaded = threads;
      const cap = threads && data.capture ? rt.hw.gx.captured() : null;
      if (cap) {   // one frame of graphics commands + GX registers + main RAM, for building the renderer offline
        post({ status: `Sending one captured frame (${(cap.fifo.length / 1024).toFixed(0)} KB of commands) to your private storage…` });
        const ram = rt.u8.slice(phys(0x80000000), phys(0x80000000) + 0x1800000);
        const gz = new Uint8Array(await new Response(new Blob([ram]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
        await uploadFile(id, 'capture/fifo.bin', cap.fifo);
        await uploadFile(id, 'capture/gxstate.bin', cap.state);
        await uploadFile(id, 'capture/ram.gz', gz);
        probe.captured = { fifo: cap.fifo.length, ramGz: gz.length };
      }
    }
    const unimpl = [...s.unimplemented].sort((a, b) => b[1] - a[1]);
    post({ done: true, id, name, entry: info.entry, probe, stats: {
      functions: s.functions, instructions: s.instructions, wasmMB: +(s.wasmBytes / 1048576).toFixed(2),
      translateMs: s.translateMs, wasmCompileMs: s.wasmCompileMs, modules: s.modules,
      emptyEntries: (s.emptyEntries ?? []).slice(0, 8).map((a) => a.toString(16)), entryInText: rt.inText(info.entry), unimplementedTotal: unimpl.reduce((n, [, c]) => n + c, 0), unimplemented: unimpl.slice(0, 12),
    } });
    if (data.file && disc) await saveGame(data.file).catch((e) => post({ saveError: String(e.message ?? e) }));
  } catch (e) { post({ error: String(e.message ?? e) }); }
};
