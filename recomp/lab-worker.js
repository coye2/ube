// ?lab: runs the full recompiler test suite on this device's own WebAssembly engine, then the
// guest-thread test (shared memory + one worker per thread) when the page is cross-origin isolated.
import { runSuite } from './test/suite.js';
import { pingPong } from './test/threads-prog.js';
self.onmessage = async ({ data }) => {
  const lines = [];
  try {
    const r = runSuite({ n: data.n ?? 500, seed: data.seed ?? (Date.now() & 0xffff), logger: (...a) => { lines.push(a.join(' ')); if (lines.length < 200) self.postMessage({ line: a.join(' ') }); } });
    let pass = r.pass, fail = r.fail;
    if (self.crossOriginIsolated) {
      const sp = () => new Worker(new URL('./thread-worker.js', import.meta.url), { type: 'module' });
      for (const irq of [false, true]) { const t = await pingPong(sp, irq); self.postMessage({ line: t.line }); t.ok ? pass++ : fail++; }
    } else { self.postMessage({ line: 'threads: skipped (page not cross-origin isolated)' }); fail++; }
    self.postMessage({ done: true, pass, fail, ms: r.ms });
  } catch (e) { self.postMessage({ error: String(e.stack ?? e) }); }
};
