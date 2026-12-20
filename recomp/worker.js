// Module worker: disc -> DOL -> wasm, entirely on the device.
import { extractDol } from './src/disc.js';
import { Runtime } from './src/runtime.js';

self.onmessage = async ({ data: { file } }) => {
  try {
    const post = (m) => self.postMessage(m);
    post({ status: 'Reading disc header…' });
    const readSlice = async (a, b) => new Uint8Array(await file.slice(a, b).arrayBuffer());
    const { id, name, format, dol } = await extractDol(readSlice, file.size);
    post({ status: `Found ${name ?? 'DOL'} ${id ? '(' + id + ')' : ''} · ${format} · ${(dol.length / 1024).toFixed(0)} KB of code. Recompiling…`, id, name });
    const rt = new Runtime({ onUnimpl: () => {} });
    const info = rt.loadDolBytes(dol);
    const s = rt.compileAll();
    const unimpl = [...s.unimplemented].sort((a, b) => b[1] - a[1]);
    post({ done: true, id, name, entry: info.entry, stats: {
      functions: s.functions, instructions: s.instructions, wasmMB: +(s.wasmBytes / 1048576).toFixed(2),
      translateMs: s.translateMs, wasmCompileMs: s.wasmCompileMs,
      emptyEntries: (s.emptyEntries ?? []).slice(0, 8).map((a) => a.toString(16)), entryInText: rt.inText(info.entry), unimplementedTotal: unimpl.reduce((n, [, c]) => n + c, 0), unimplemented: unimpl.slice(0, 12),
    } });
  } catch (e) { self.postMessage({ error: String(e.message ?? e) }); }
};
