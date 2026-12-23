// Recompile Wind Waker's REL modules to C with relocation-aware code.
// RELs are linked at run time (OSLink) at addresses that depend on the heap, so every relocated operand
// becomes a run-time expression: ppc_relbase(module, section) + addend. Each REL's code gets a virtual
// address range 0xA0000000 + (id << 20) for labels and direct calls; the runtime maps a REL's real
// load address back to these functions (table in rels_table.c).
// usage: node tools/rel-c.mjs <dir with .rel files> <decomp config/GZLE01> <main.dol symbols.txt> <out dir>
import { readFileSync, writeFileSync, readdirSync, mkdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { decode } from '../src/ppc.js';
import { emitC, fname } from '../src/recomp-c.js';
import { yaz0 } from './gcdisc.mjs';

const [relDir, cfgDir, dolSyms, outDir] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const hex = (v) => '0x' + (v >>> 0).toString(16) + 'u';
const files = [];
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (f.endsWith('.rel')) files.push(p); } };
walk(relDir);

// main.dol functions (direct calls from RELs)
const dolFns = new Set();
for (const l of readFileSync(dolSyms, 'utf8').split('\n')) { const m = l.match(/= \.(text|init):0x([0-9A-F]{8}); \/\/ type:function/i); if (m) dolFns.add(parseInt(m[2], 16)); }

const VA = (id, off) => (0xa0000000 + id * 0x100000 + off) >>> 0;
const table = [], stats = { rels: 0, fns: 0, insns: 0, relocs: 0, multiExec: 0, unimpl: new Map() };
for (const path of files.sort()) {
  const b = yaz0(readFileSync(path)), dv = new DataView(b.buffer, b.byteOffset, b.byteLength), u32 = (o) => dv.getUint32(o);
  const id = u32(0), nsec = u32(0x0c), secOff = u32(0x10), relOff = u32(0x24), impOff = u32(0x28), impSize = u32(0x2c);
  const name = basename(path, '.rel');
  const secs = []; for (let k = 0; k < nsec; k++) { const o = u32(secOff + 8 * k), sz = u32(secOff + 8 * k + 4); secs.push({ off: o & ~3, exec: o & 1, size: sz }); }
  const execSecs = secs.map((s, k) => (s.exec && s.size ? k : -1)).filter((k) => k >= 0);
  if (execSecs.length !== 1) { stats.multiExec++; if (!execSecs.length) continue; }
  const tsec = execSecs[0], text = secs[tsec];
  // relocations that patch the text section: offset -> { type, module, section, addend }
  const rel = new Map(), labels = new Set();
  for (let k = 0; k < impSize; k += 8) {
    const mod = u32(impOff + k); let p = u32(impOff + k + 4), sec = -1, off = 0;
    for (;; p += 8) {
      const dOff = dv.getUint16(p), type = b[p + 2], s = b[p + 3], add = u32(p + 4);
      if (type === 203) break;
      if (type === 202) { sec = s; off = 0; continue; }
      off += dOff;
      if (type === 1 && sec !== tsec && mod === id && s === tsec) labels.add(VA(id, add));   // data word pointing at code: function pointer or switch case
      if (type === 201 || type === 0 || sec !== tsec) continue;
      rel.set(off & ~3, { type, mod, sec: s, add, off });
    }
  }
  stats.relocs += rel.size;
  // functions from the decomp's per-module symbols
  const symPath = join(cfgDir, 'rels', name, 'symbols.txt');
  let entries = [];
  try {
    for (const l of readFileSync(symPath, 'utf8').split('\n')) { const m = l.match(/= \.text:0x([0-9A-F]+); \/\/ type:function/i); if (m) entries.push(VA(id, parseInt(m[1], 16))); }
  } catch { entries = [VA(id, 0)]; }
  if (!entries.length) continue;
  const read = (pc) => { const o = pc - VA(id, 0); return o >= 0 && o + 4 <= text.size ? u32(text.off + o) : 0; };
  const inText = (pc) => pc >= VA(id, 0) && pc < VA(id, text.size);
  const target = (r) => r.mod === 0 ? hex(r.add) : `(ppc_relbase(${r.mod}, ${r.sec}) + ${hex(r.add)})`;
  const decodeAt = (pc) => {
    const i = decode(read(pc), pc), r = rel.get(pc - VA(id, 0));
    if (!r) return i;
    const T = target(r);
    if (r.type === 4 || r.type === 3) i.immC = `(${T}) & 0xffffu`;
    else if (r.type === 5) i.immC = `(${T}) >> 16`;
    else if (r.type === 6) i.immC = `((${T}) + 0x8000u) >> 16`;
    else if (r.type === 10 || r.type === 11) {
      if (r.mod === 0) i.target = r.add >>> 0;
      else if (r.mod === id && r.sec === tsec) i.target = VA(id, r.add);
      else i.dynTarget = T;
    }
    return i;
  };
  const unimpl = new Map();
  const { code, count } = emitC(entries, read, { unimpl, inText, decodeAt, externs: dolFns, labels, ctrAddr: `(c->ctr & ~3u) - ppc_relbase(${id}, ${tsec}) + ${hex(VA(id, 0))}` });
  for (const [k, v] of unimpl) stats.unimpl.set(k, (stats.unimpl.get(k) ?? 0) + v);
  writeFileSync(join(outDir, `rel_${name}.c`), code);
  table.push({ id, name, tsec, size: text.size, fns: entries });
  stats.rels++; stats.fns += entries.length; stats.insns += count;
}
// lookup table: module id, text section, size, sorted function list (offset, pointer)
const lines = ['#include "ppc_rt.h"', '#include "rels.h"'];
for (const t of table) lines.push(...t.fns.map((e) => `void ${fname(e)}(CPU *c);`));
for (const t of table) lines.push(`static const RelFn fns_${t.id}[] = { ${t.fns.sort((a, b) => a - b).map((e) => `{ ${hex(e - VA(t.id, 0))}, ${fname(e)} }`).join(', ')} };`);
lines.push(`const RelModule ppc_rel_modules[] = {\n${table.map((t) => `  { ${t.id}, ${t.tsec}, ${hex(t.size)}, ${t.fns.length}, fns_${t.id}, "${t.name}" },`).join('\n')}\n};`, `const int ppc_rel_module_count = ${table.length};`);
writeFileSync(join(outDir, 'rels_table.c'), lines.join('\n') + '\n');
writeFileSync(join(outDir, 'rels.h'), `#pragma once\ntypedef struct { uint32_t off; void (*fn)(CPU *); } RelFn;\ntypedef struct { uint32_t id, text_section, text_size, count; const RelFn *fns; const char *name; } RelModule;\nextern const RelModule ppc_rel_modules[];\nextern const int ppc_rel_module_count;\n`);
console.log(`${stats.rels} RELs, ${stats.fns} functions, ${stats.insns} insns, ${stats.relocs} code relocations, ${stats.multiExec} with !=1 exec section, unsupported ${[...stats.unimpl].map(([k, v]) => k + ':' + v).join(' ') || 'none'}`);
