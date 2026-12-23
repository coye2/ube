// Differential fuzzing of the C backend: random integer programs are recompiled to C, built with the
// system C compiler, run natively, and compared register-for-register (plus a data block) with the interpreter.
import { Asm } from './asm.js';
import { Interp, phys } from '../src/ppc.js';
import { emitC, RT_H, fname } from '../src/recomp-c.js';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const COUNT = +(process.argv[2] ?? 300), SEED = +(process.argv[3] ?? 4242);
const SENTINEL = 0x80fffff0, DATA = 0x80200000;
function rng(seed) { let x = seed >>> 0 || 1; return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x >>> 0; }; }
const R = rng(SEED), rnd = (n) => R() % n, reg = () => rnd(31);
const base = 0x80010000, A = new Asm(base), entries = [];
const XO = [266, 40, 235, 10, 138, 202, 234, 8, 136, 200, 232, 104, 75, 11, 491, 459];
const XL = [28, 444, 316, 60, 412, 124, 476, 284, 24, 536, 792, 26, 922, 954];
const CRO = [257, 129, 289, 225, 33, 449, 417, 193];
for (let p = 0; p < COUNT; p++) {
  entries.push(A.pc);
  const len = 8 + rnd(24);
  for (let k = 0; k < len; k++) {
    A.label(`p${p}_${k}`);
    const t = rnd(21);
    if (t < 5) A.X(XO[rnd(XO.length)], reg(), rnd(32), rnd(32), rnd(2));
    else if (t < 9) { const xo = XL[rnd(XL.length)]; A.X(xo, rnd(32), reg(), xo === 26 || xo >= 922 ? 0 : rnd(32), rnd(2)); }
    else if (t < 10) A.X(824, rnd(32), reg(), rnd(32), rnd(2));
    else if (t < 12) A.D([7, 8, 12, 13, 14, 15][rnd(6)], reg(), rnd(32), R());
    else if (t < 13) A.D([24, 25, 26, 27, 28, 29][rnd(6)], rnd(32), reg(), R());
    else if (t < 14) A.M([20, 21, 23][rnd(3)], rnd(32), reg(), rnd(32), rnd(32), rnd(32), rnd(2));
    else if (t < 15) rnd(2) ? A.D(rnd(2) ? 11 : 10, (rnd(8) << 2), rnd(32), R()) : A.X(rnd(2) ? 0 : 32, rnd(8) << 2, rnd(32), rnd(32));
    else if (t < 16) A.XL(CRO[rnd(CRO.length)], rnd(32), rnd(32), rnd(32));
    else if (t < 17) { const op = [32, 34, 40, 42, 36, 38, 44, 33, 37][rnd(9)]; A.D(op, op >= 36 && op !== 37 ? rnd(32) : reg(), 31, rnd(60)); }
    else if (t < 18) rnd(2) ? A.X(19, reg(), 0, 0) : A.w((31 << 26) | (rnd(32) << 21) | (rnd(256) << 12) | (144 << 1));
    else if (t < 19) rnd(2) ? A.mtctr(rnd(32)) : A.X(467, rnd(32), 1, 0);
    else if (t < 20) A.XL(0, rnd(8) << 2, rnd(8) << 2, 0);                           // mcrf
    else { const skip = 1 + rnd(4), bo = [4, 12, 16, 18, 0, 2, 8, 10, 20][rnd(9)]; A.bc(bo, rnd(32), `p${p}_${Math.min(k + skip, len)}`); }
  }
  A.label(`p${p}_${len}`).blr();
}
// lwzu/stwu (33/37) above update r31: keep the data base intact by restoring it is not possible, so they target reg() / r31 base
const words = A.words();
const read = (pc) => words[(pc - base) / 4];
const { code, count, unimpl } = emitC(entries, read);
if (unimpl.size) throw new Error('unimplemented in C backend: ' + [...unimpl.keys()]);

const dir = new URL('../.cfuzz/', import.meta.url).pathname; mkdirSync(dir, { recursive: true });
writeFileSync(dir + 'ppc_rt.h', RT_H);
writeFileSync(dir + 'prog.c', code);
writeFileSync(dir + 'main.c', `#include "ppc_rt.h"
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
    uint32_t hdr[36]; fread(hdr, 4, 36, in);
    memcpy(c.r, hdr, 128); c.cr = hdr[32]; c.xer = hdr[33]; c.ctr = hdr[34]; c.lr = hdr[35];
    fread(ppc_mem + (${DATA} & RAM_MASK), 1, 128, in);
    c.tick = 1 << 30; if (interp) ppc_interp(&c, E[p]); else F[p](&c);
    hdr[32] = c.cr; hdr[33] = c.xer; hdr[34] = c.ctr; memcpy(hdr, c.r, 128);
    fwrite(hdr, 4, 35, out); fwrite(ppc_mem + (${DATA} & RAM_MASK), 1, 128, out);
  }
  fclose(out); return 0;
}
`);
const t0 = Date.now();
execFileSync('gcc', ['-O2', '-w', '-o', dir + 'prog', '-I' + dir, dir + 'main.c', dir + 'prog.c', new URL('../native/interp.c', import.meta.url).pathname, '-lm']);
const buildMs = Date.now() - t0;

// inputs + interpreter results (one full-size guest memory, like the C side)
const mem = new Uint8Array(phys(0) + 0x02000000 + 0x10000), mdv = new DataView(mem.buffer);
words.forEach((w, k) => mdv.setUint32(phys(base + 4 * k), w));
const inBuf = [], expect = [];
for (let p = 0; p < COUNT; p++) {
  const regs = []; for (let k = 0; k < 31; k++) regs[k] = rnd(4) ? R() : [0, 1, -1, 0x80000000, 31, 32, 33, 63][rnd(8)];
  regs[31] = DATA; const cr = R(), xer = R() & 0xe0000000, ctr = rnd(3) ? rnd(4) : R();
  const data = new Uint8Array(128); for (let k = 0; k < 128; k++) data[k] = R();
  const hdr = new Uint32Array(36); for (let k = 0; k < 32; k++) hdr[k] = regs[k]; hdr[32] = cr; hdr[33] = xer; hdr[34] = ctr; hdr[35] = SENTINEL;
  inBuf.push(Buffer.from(hdr.buffer), Buffer.from(data));
  mem.set(data, phys(DATA));
  const it = new Interp(mem, {});
  for (let k = 0; k < 32; k++) it.r[k] = regs[k]; it.cr = cr >>> 0; it.xer = xer >>> 0; it.ctr = ctr >>> 0; it.lr = SENTINEL; it.pc = entries[p];
  it.run(SENTINEL, 1e6);
  expect.push({ r: [...it.r].map((x) => x >>> 0), cr: it.cr >>> 0, xer: it.xer >>> 0, ctr: it.ctr >>> 0, data: mem.slice(phys(DATA), phys(DATA) + 128) });
}
writeFileSync(dir + 'in.bin', Buffer.concat(inBuf));
let fails = 0;
for (const mode of ['generated', 'interp.c']) {
execFileSync(dir + 'prog', [dir + 'in.bin', dir + 'out.bin', ...(mode === 'interp.c' ? ['i'] : [])]);
const ob = readFileSync(dir + 'out.bin'), rec = 35 * 4 + 128;
for (let p = 0; p < COUNT; p++) {
  const o = ob.subarray(p * rec, (p + 1) * rec), u = new Uint32Array(o.buffer.slice(o.byteOffset, o.byteOffset + 140)), e = expect[p], diffs = [];
  for (let k = 0; k < 32; k++) if (u[k] !== e.r[k]) diffs.push(`r${k} C ${u[k].toString(16)} interp ${e.r[k].toString(16)}`);
  for (const [n, k] of [['cr', 32], ['xer', 33], ['ctr', 34]]) if (u[k] !== e[n]) diffs.push(`${n} C ${u[k].toString(16)} interp ${e[n].toString(16)}`);
  const d = o.subarray(140); for (let k = 0; k < 128; k++) if (d[k] !== e.data[k]) { diffs.push(`mem+${k}`); break; }
  if (diffs.length) { if (++fails <= 5) console.log(`c-fuzz#${p} ${mode} WRONG: ${diffs.slice(0, 4).join(', ')}`); }
}
}
console.log(`c-fuzz: ${COUNT} programs, ${count} insns, gcc ${buildMs} ms, ${fails ? fails + ' WRONG' : 'generated C and interp.c match OK'}`);
if (fails) process.exit(1);
