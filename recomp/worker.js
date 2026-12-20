// Module worker: disc -> DOL -> wasm, entirely on the device.
import { extractDol, openDiscSync } from './src/disc.js';
import { Runtime } from './src/runtime.js';
import { setupLowMemory, runProbe } from './src/boot.js';

self.onmessage = async ({ data: { file } }) => {
  try {
    const post = (m) => self.postMessage(m);
    post({ status: 'Reading disc header…' });
    const readSlice = async (a, b) => new Uint8Array(await file.slice(a, b).arrayBuffer());
    const { id, name, format, dol, disc, header } = await extractDol(readSlice, file.size);
    post({ status: `Found ${name ?? 'DOL'} ${id ? '(' + id + ')' : ''} · ${format} · ${(dol.length / 1024).toFixed(0)} KB of code. Recompiling…`, id, name });
    const rt = new Runtime({ onUnimpl: () => {} });
    const info = rt.loadDolBytes(dol);
    let last = 0;
    const s = await rt.compileAllAsync([], { onProgress: (p) => {
      const now = Date.now(); if (now - last < 250 && p.done < p.total) return; last = now;
      post({ status: `Recompiling ${name ?? 'DOL'}… ${Math.round(100 * p.done / p.total)}% (${p.done.toLocaleString()} of ${p.total.toLocaleString()} functions, ${p.modules} modules)` });
    } });
    let probe = null;
    if (disc) {
      post({ status: `Booting ${name} for 5 seconds…` });
      const frs = new FileReaderSync();
      rt.hw.disc = openDiscSync((a, b) => new Uint8Array(frs.readAsArrayBuffer(file.slice(a, b))));
      await setupLowMemory(rt, disc, header);
      probe = runProbe(rt, info.entry, { seconds: 5 });
    }
    const unimpl = [...s.unimplemented].sort((a, b) => b[1] - a[1]);
    post({ done: true, id, name, entry: info.entry, probe, stats: {
      functions: s.functions, instructions: s.instructions, wasmMB: +(s.wasmBytes / 1048576).toFixed(2),
      translateMs: s.translateMs, wasmCompileMs: s.wasmCompileMs, modules: s.modules,
      emptyEntries: (s.emptyEntries ?? []).slice(0, 8).map((a) => a.toString(16)), entryInText: rt.inText(info.entry), unimplementedTotal: unimpl.reduce((n, [, c]) => n + c, 0), unimplemented: unimpl.slice(0, 12),
    } });
  } catch (e) { self.postMessage({ error: String(e.message ?? e) }); }
};
