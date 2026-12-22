// Emit C for all of Wind Waker's main.dol using the decomp's function symbols; report coverage.
import { readFileSync, writeFileSync } from 'node:fs';
import { emitC } from '../src/recomp-c.js';
import { parseDol } from '../src/ppc.js';
const dolB = readFileSync('/home/claude/tww-src/orig/GZLE01/sys/main.dol');
const dol = parseDol(new Uint8Array(dolB));
const secs = dol.sections ?? dol.text ?? null;
const dv = new DataView(dolB.buffer, dolB.byteOffset);
const text = []; for (let k = 0; k < 7; k++) { const off = dv.getUint32(k * 4), addr = dv.getUint32(0x48 + k * 4), size = dv.getUint32(0x90 + k * 4); if (size) text.push([addr, addr + size, off]); }
const read = (a) => { for (const [lo, hi, off] of text) if (a >= lo && a < hi) return dv.getUint32(off + a - lo); return 0; };
const inText = (a) => text.some(([lo, hi]) => a >= lo && a < hi);
const fns = [];
for (const l of readFileSync('/home/claude/tww-src/config/GZLE01/symbols.txt', 'utf8').split('\n')) {
  const m = l.match(/^(\S+) = \.(text|init):0x([0-9A-F]{8}); \/\/ type:function size:0x([0-9A-F]+)/i);
  if (m) fns.push(parseInt(m[3], 16));
}
const t0 = Date.now();
const unimpl = new Map();
const { code, count } = emitC(fns, read, { unimpl, inText });
writeFileSync('/home/claude/ww.c', code);
const miss = [...unimpl].sort((a, b) => b[1] - a[1]);
const missN = miss.reduce((n, [, c]) => n + c, 0);
console.log(`${fns.length} functions, ${count} insns, ${(code.length / 1e6).toFixed(1)} MB C, ${Date.now() - t0} ms; unsupported ${missN} (${(100 * missN / count).toFixed(1)}%)`);
console.log(miss.slice(0, 25).map(([o, c]) => `${o}:${c}`).join(' '));
