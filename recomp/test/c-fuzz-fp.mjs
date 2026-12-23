// Differential fuzzing of the C backend's floating point / paired singles against the interpreter
// (same program generator as the wasm FP fuzz in suite.js). NaNs may differ only in sign/payload.
import { Asm } from './asm.js';
import { Interp, phys, STATE, S } from '../src/ppc.js';
import { emitC, RT_H, fname } from '../src/recomp-c.js';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const COUNT = +(process.argv[2] ?? 300), SEED = +(process.argv[3] ?? 99);
const SENTINEL = 0x80fffff0, DATA = 0x80200000, DLEN = 160;
function rng(seed) { let x = seed >>> 0 || 1; return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x >>> 0; }; }
const f64bits = (x) => new DataView(new Float64Array([x]).buffer).getBigUint64(0, true);
const POOL = [0, -0, 1, -1, 0.5, 3.25, -7.75, 1e10, -1e-10, 255.9, 65535.5, -40000, 1e300, 1e-300, Infinity, -Infinity, NaN,
  2147483647.5, -2147483648.7, 2.5, 3.5, -2.5, 1 / 3, 1e-45, 3.4e38, 127.5, -128.5, 0.0078125];
const R = rng(SEED), rnd = (n) => R() % n, f = () => rnd(32);
const base = 0x80080000, A = new Asm(base), entries = [];
const A63 = [18, 20, 21, 23, 25, 26, 28, 29, 30, 31], A59 = [18, 20, 21, 24, 25, 28, 29, 30, 31];
const A4 = [10, 11, 12, 13, 14, 15, 18, 20, 21, 23, 24, 25, 26, 28, 29, 30, 31];
const X63 = [12, 14, 15, 40, 72, 136, 264], X4 = [40, 72, 136, 264, 528, 560, 592, 624];
const LDST = [48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 60, 61], LDSTX = [535, 567, 599, 631, 663, 695, 727, 759, 983];
for (let p = 0; p < COUNT; p++) {
  entries.push(A.pc);
  const len = 8 + rnd(24);
  for (let k = 0; k < len; k++) {
    A.label(`q${p}_${k}`);
    const t = rnd(24);
    if (t < 5) A.w((63 << 26) | (f() << 21) | (f() << 16) | (f() << 11) | (f() << 6) | (A63[rnd(A63.length)] << 1));
    else if (t < 8) A.w((59 << 26) | (f() << 21) | (f() << 16) | (f() << 11) | (f() << 6) | (A59[rnd(A59.length)] << 1));
    else if (t < 12) A.w((4 << 26) | (f() << 21) | (f() << 16) | (f() << 11) | (f() << 6) | (A4[rnd(A4.length)] << 1));
    else if (t < 14) { const is63 = rnd(2); A.w(((is63 ? 63 : 4) << 26) | (f() << 21) | (f() << 16) | (f() << 11) | ((is63 ? X63[rnd(X63.length)] : X4[rnd(X4.length)]) << 1)); }
    else if (t < 15) { const is63 = rnd(2); A.w(((is63 ? 63 : 4) << 26) | (rnd(8) << 23) | (f() << 16) | (f() << 11) | ((is63 ? [0, 32][rnd(2)] : [0, 32, 64, 96][rnd(4)]) << 1)); }
    else if (t < 18) {
      const op = LDST[rnd(LDST.length)], upd = [49, 51, 53, 55, 57, 61].includes(op), ra = upd ? 29 : 31;
      if (op >= 56) A.w((op << 26) | (f() << 21) | (ra << 16) | (rnd(2) << 15) | (rnd(8) << 12) | rnd(80));
      else A.w((op << 26) | (f() << 21) | (ra << 16) | rnd(80));
    } else if (t < 20) {
      if (rnd(2)) { const xo = LDSTX[rnd(LDSTX.length)]; A.w((31 << 26) | (f() << 21) | ((xo & 32 ? 29 : 31) << 16) | (30 << 11) | (xo << 1)); }
      else { const xo = [6, 7, 38, 39][rnd(4)]; A.w((4 << 26) | (f() << 21) | ((xo >= 38 ? 29 : 31) << 16) | (30 << 11) | (rnd(2) << 10) | (rnd(8) << 7) | (xo << 1)); }
    } else if (t < 21) [
      () => A.w((63 << 26) | (f() << 21) | (583 << 1)), () => A.w((63 << 26) | (rnd(256) << 17) | (f() << 11) | (711 << 1)),
      () => A.w((63 << 26) | (f() << 21) | ([38, 70][rnd(2)] << 1)), () => A.w((63 << 26) | (rnd(8) << 23) | (rnd(16) << 12) | (134 << 1)),
    ][rnd(4)]();
    else A.bc([4, 12][rnd(2)], rnd(32), `q${p}_${Math.min(k + 1 + rnd(3), len)}`);
  }
  A.label(`q${p}_${len}`).blr();
}
const words = A.words(), read = (pc) => words[(pc - base) / 4];
const { code, count, unimpl } = emitC(entries, read);
if (unimpl.size) throw new Error('unimplemented in C backend: ' + [...unimpl.keys()]);
const dir = new URL('../.cfuzz/', import.meta.url).pathname; mkdirSync(dir, { recursive: true });
writeFileSync(dir + 'ppc_rt.h', RT_H); writeFileSync(dir + 'progfp.c', code);
// record: r[32] cr fpscr gqr[8] (42 u32 = 168 bytes), f[64] (512 bytes), data[160]
writeFileSync(dir + 'mainfp.c', `#include "ppc_rt.h"
#include <stdio.h>
#include <stdlib.h>
uint8_t *ppc_mem;
void ppc_unimpl(CPU *c, uint32_t pc, uint32_t w) { fprintf(stderr, "unimpl %08x @%08x\\n", w, pc); exit(2); }
void ppc_call(CPU *c, uint32_t t) { fprintf(stderr, "call %08x\\n", t); exit(3); }
void ppc_tick(CPU *c, uint32_t pc) { c->tick = 1 << 30; }
void ppc_icbi(CPU *c, uint32_t a) {}
void ppc_lcdma(CPU *c) {}
void ppc_rfi(CPU *c) {}
void ppc_sc(CPU *c) {}
uint32_t ppc_mftb(CPU *c, uint32_t s) { return 0; }
int ppc_has_fn(uint32_t a) { return 0; }
uint32_t ppc_slow_r(uint32_t a, int n) { fprintf(stderr, "slow read %08x\\n", a); exit(4); }
void ppc_slow_w(uint32_t a, int n, uint32_t v) { fprintf(stderr, "slow write %08x\\n", a); exit(4); }
void ppc_interp(CPU *c, uint32_t pc);
${entries.map((e) => `void ${fname(e)}(CPU *c);`).join('\n')}
static const uint32_t E[] = { ${entries.map((e) => e + 'u').join(', ')} }, W[] = { ${words.map((w) => w + 'u').join(', ')} };
static void (*const F[])(CPU *) = { ${entries.map(fname).join(', ')} };
int main(int argc, char **argv) {
  ppc_mem = calloc(1, RAM_MASK + 1);
  FILE *in = fopen(argv[1], "rb"), *out = fopen(argv[2], "wb"); const int interp = argc > 3;
  for (unsigned k = 0; k < sizeof W / 4; k++) ST32(${base}u + 4 * k, W[k]);
  for (int p = 0; p < ${COUNT}; p++) {
    static CPU c; memset(&c, 0, sizeof c);
    uint32_t h[42]; fread(h, 4, 42, in); fread(c.f, 8, 64, in); fread(ppc_mem + (${DATA} & RAM_MASK), 1, ${DLEN}, in);
    memcpy(c.r, h, 128); c.cr = h[32]; c.fpscr = h[33]; for (int k = 0; k < 8; k++) c.spr[912 + k] = h[34 + k]; c.lr = ${SENTINEL}u;
    c.tick = 1 << 30; if (interp) ppc_interp(&c, E[p]); else F[p](&c);
    memcpy(h, c.r, 128); h[32] = c.cr; h[33] = c.fpscr;
    fwrite(h, 4, 42, out); fwrite(c.f, 8, 64, out); fwrite(ppc_mem + (${DATA} & RAM_MASK), 1, ${DLEN}, out);
  }
  fclose(out); return 0;
}
`);
const t0 = Date.now();
execFileSync('gcc', ['-O2', '-w', '-ffp-contract=off', '-o', dir + 'progfp', '-I' + dir, new URL('../native/interp.c', import.meta.url).pathname, dir + 'mainfp.c', dir + 'progfp.c', '-lm']);
const buildMs = Date.now() - t0;
const mem = new Uint8Array(phys(0) + 0x02000000 + 0x10000), mdv = new DataView(mem.buffer);
words.forEach((w, k) => mdv.setUint32(phys(base + 4 * k), w));
const isNaN64 = (b) => (b & 0x7ff0000000000000n) === 0x7ff0000000000000n && (b & 0xfffffffffffffn) !== 0n;
const inBuf = [], expect = [];
for (let p = 0; p < COUNT; p++) {
  const r = new Uint32Array(32); r[31] = DATA; r[30] = rnd(40); r[29] = DATA + 40;
  const cr = R(), fpscr = R();
  const fpr = Array.from({ length: 64 }, () => rnd(5) === 0 ? BigInt(R()) << 32n | BigInt(R())
    : f64bits(rnd(3) ? POOL[rnd(POOL.length)] : Math.fround((R() / 0x1000000 - 128) * (rnd(2) ? 1 : 1e-3))));
  const gqr = Array.from({ length: 8 }, () => ([0, 4, 5, 6, 7][rnd(5)] << 16) | (rnd(64) << 24) | [0, 4, 5, 6, 7][rnd(5)] | (rnd(64) << 8));
  const data = new Uint8Array(DLEN); for (let k = 0; k < DLEN; k++) data[k] = R();
  const h = new Uint32Array(42); h.set(r); h[32] = cr; h[33] = fpscr; gqr.forEach((g, k) => (h[34 + k] = g));
  const fb = new BigUint64Array(fpr);
  inBuf.push(Buffer.from(h.buffer), Buffer.from(fb.buffer), Buffer.from(data));
  mem.set(data, phys(DATA));
  const it = new Interp(mem, {});
  for (let k = 0; k < 32; k++) it.r[k] = r[k];
  for (let k = 0; k < 32; k++) { it.f.sb0(k, fpr[2 * k]); it.f.sb1(k, fpr[2 * k + 1]); }
  gqr.forEach((g, n) => mdv.setUint32(STATE + S.SPR + (912 + n) * 4, g, true));
  it.cr = cr >>> 0; it.fpscr = fpscr >>> 0; it.lr = SENTINEL; it.pc = entries[p];
  it.run(SENTINEL, 1e6);
  expect.push({ r: [...it.r].map((x) => x >>> 0), cr: it.cr >>> 0, fpscr: it.fpscr >>> 0,
    f: Array.from({ length: 64 }, (_, j) => (j & 1 ? it.f.b1(j >> 1) : it.f.b0(j >> 1))), data: mem.slice(phys(DATA), phys(DATA) + DLEN) });
}
writeFileSync(dir + 'infp.bin', Buffer.concat(inBuf));
let fails = 0;
for (const mode of ['generated', 'interp.c']) {
execFileSync(dir + 'progfp', [dir + 'infp.bin', dir + 'outfp.bin', ...(mode === 'interp.c' ? ['i'] : [])]);
const ob = readFileSync(dir + 'outfp.bin'), rec = 168 + 512 + DLEN;
const nanAt = (m, j) => j >= 0 && ((m[j] & 0x7f) === 0x7f) && (m[j + 1] & 0x80) && ((m[j + 1] & 0x7f) | m[j + 2] | m[j + 3]);
for (let p = 0; p < COUNT; p++) {
  const o = Buffer.from(ob.subarray(p * rec, (p + 1) * rec)), e = expect[p], diffs = [];
  for (let k = 0; k < 32; k++) if (o.readUInt32LE(4 * k) !== e.r[k]) diffs.push(`r${k}`);
  if (o.readUInt32LE(128) !== e.cr) diffs.push(`cr C ${o.readUInt32LE(128).toString(16)} interp ${e.cr.toString(16)}`);
  if (o.readUInt32LE(132) !== e.fpscr) diffs.push('fpscr');
  for (let j = 0; j < 64; j++) { const x = o.readBigUInt64LE(168 + 8 * j), y = e.f[j]; if (x !== y && !(isNaN64(x) && isNaN64(y))) diffs.push(`f${j >> 1}.ps${j & 1} C ${x.toString(16)} interp ${y.toString(16)}`); }
  const d = o.subarray(680);
  for (let k = 0; k < DLEN; k++) if (d[k] !== e.data[k]) { let nan = false; for (let j = k - 3; j <= k; j++) if (nanAt(d, j) && nanAt(e.data, j)) nan = true; if (!nan) { diffs.push(`mem+${k} C ${d[k]} interp ${e.data[k]}`); break; } }
  if (diffs.length && ++fails <= 6) console.log(`c-fuzz-fp#${p} ${mode} WRONG: ${diffs.slice(0, 4).join(', ')}`);
}
}
console.log(`c-fuzz-fp: ${COUNT} programs, ${count} insns, gcc ${buildMs} ms, ${fails ? fails + ' WRONG' : 'generated C and interp.c match OK'}`);
if (fails) process.exit(1);
