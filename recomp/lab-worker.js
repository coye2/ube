// ?lab: runs the full recompiler test suite on this device's own WebAssembly engine.
import { runSuite } from './test/suite.js';
self.onmessage = ({ data }) => {
  const lines = [];
  try {
    const r = runSuite({ n: data.n ?? 500, seed: data.seed ?? (Date.now() & 0xffff), logger: (...a) => { lines.push(a.join(' ')); if (lines.length < 200) self.postMessage({ line: a.join(' ') }); } });
    self.postMessage({ done: true, ...r });
  } catch (e) { self.postMessage({ error: String(e.stack ?? e) }); }
};
