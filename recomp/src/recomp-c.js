// PowerPC -> C static recompiler (backend for native PC builds). Same decoder as the wasm recompiler;
// each guest function becomes one C function with a label per basic block. Integer core for now:
// unsupported instructions call ppc_unimpl(c, pc, word) so a build still links and the gap is visible.
import { decode, mask, NOPS } from './ppc.js';

export const RT_H = String.raw`#pragma once
#include <stdint.h>
#include <string.h>
#include <math.h>
typedef struct CPU {
  uint32_t r[32]; uint32_t lr, ctr, cr, xer, msr, pc, fpscr, resume; int32_t tick; uint32_t decw; /* decw counts mtdec: every write arms the timer */
  double f[32][2];                              /* paired-single register file: ps0, ps1 */
  uint32_t spr[1024]; uint32_t sr[16];
} CPU;
extern uint8_t *ppc_mem;                       /* guest physical memory (RAM_MASK + 1 bytes) */
#define RAM_MASK 0x01ffffffu
void ppc_unimpl(CPU *c, uint32_t pc, uint32_t w);
void ppc_call(CPU *c, uint32_t target);        /* indirect call through the function table */
uint32_t ppc_mftb(CPU *c, uint32_t spr);       /* time base (268 lower, 269 upper) */
void ppc_sc(CPU *c);                           /* system call */
void ppc_rfi(CPU *c);                          /* return from interrupt: runtime switches context */
uint32_t ppc_relbase(uint32_t module, uint32_t section); /* load address of a REL module's section */
void ppc_tick(CPU *c, uint32_t pc);            /* periodic: interrupts, timers (called on backward branches) */
void ppc_icbi(CPU *c, uint32_t a);             /* instruction cache invalidate: code at a may have changed */
void ppc_lcdma(CPU *c);                        /* locked cache DMA (mtspr DMAL) */
uint32_t ppc_slow_r(uint32_t a, int size);     /* hardware registers (0xCC......) and locked cache (0xE000....) */
void ppc_slow_w(uint32_t a, int size, uint32_t v);
/* RAM through any mirror (physical, cached 0x8, uncached 0xC0) is one compare; everything above goes out of line */
/* a game that keeps code at 0x7F000000 (paged in from ARAM on the console) needs the addresses below 0x80000000 told apart */
#ifdef PPC_VM
#define FAST(a) __builtin_expect((a) - 0x80000000u < 0x48000000u, 1)
#else
#define FAST(a) __builtin_expect((a) < 0xc8000000u, 1)
#endif
static inline uint32_t PHYS(uint32_t a) { return a & RAM_MASK; }
static inline uint32_t LD32(uint32_t a) { if (!FAST(a)) return ppc_slow_r(a, 4); uint32_t v; memcpy(&v, ppc_mem + PHYS(a), 4); return __builtin_bswap32(v); }
static inline uint32_t LD16(uint32_t a) { if (!FAST(a)) return ppc_slow_r(a, 2); uint16_t v; memcpy(&v, ppc_mem + PHYS(a), 2); return __builtin_bswap16(v); }
static inline uint32_t LD8(uint32_t a) { if (!FAST(a)) return ppc_slow_r(a, 1); return ppc_mem[PHYS(a)]; }
static inline void ST32(uint32_t a, uint32_t v) { if (!FAST(a)) { ppc_slow_w(a, 4, v); return; } v = __builtin_bswap32(v); memcpy(ppc_mem + PHYS(a), &v, 4); }
static inline void ST16(uint32_t a, uint32_t v) { if (!FAST(a)) { ppc_slow_w(a, 2, v & 0xffff); return; } uint16_t h = __builtin_bswap16((uint16_t)v); memcpy(ppc_mem + PHYS(a), &h, 2); }
static inline void ST8(uint32_t a, uint32_t v) { if (!FAST(a)) { ppc_slow_w(a, 1, v & 0xff); return; } ppc_mem[PHYS(a)] = (uint8_t)v; }
static inline uint32_t ROTL(uint32_t x, uint32_t n) { n &= 31; return n ? (x << n) | (x >> (32 - n)) : x; }
static inline void SETCR(CPU *c, int f, uint32_t nib) { int s = 28 - 4 * f; c->cr = (c->cr & ~(0xfu << s)) | (nib << s); }
static inline void CMPS(CPU *c, int f, int32_t x, int32_t y) { SETCR(c, f, (x < y ? 8 : x > y ? 4 : 2) | (c->xer >> 31)); }
static inline void CMPU(CPU *c, int f, uint32_t x, uint32_t y) { SETCR(c, f, (x < y ? 8 : x > y ? 4 : 2) | (c->xer >> 31)); }
static inline void REC(CPU *c, uint32_t v) { CMPS(c, 0, (int32_t)v, 0); }
static inline uint32_t CRBIT(CPU *c, int b) { return (c->cr >> (31 - b)) & 1; }
static inline void SETCRBIT(CPU *c, int b, uint32_t v) { int s = 31 - b; c->cr = (c->cr & ~(1u << s)) | ((v & 1) << s); }
static inline uint32_t CA(CPU *c) { return (c->xer >> 29) & 1; }
static inline uint32_t ADD3(CPU *c, uint32_t x, uint32_t y, uint32_t ci) {
  uint64_t s = (uint64_t)x + y + ci; c->xer = (c->xer & ~0x20000000u) | ((uint32_t)(s >> 32) << 29); return (uint32_t)s; }
static inline uint32_t DIVW(int32_t x, int32_t y) { return (y == 0 || (x == INT32_MIN && y == -1)) ? (x < 0 ? 0xffffffffu : 0) : (uint32_t)(x / y); }
static inline uint32_t DIVWU(uint32_t x, uint32_t y) { return y ? x / y : 0; }
static inline uint32_t SRAW(CPU *c, uint32_t xu, uint32_t n) {
  int32_t x = (int32_t)xu; uint32_t ca, r;
  if (n > 31) { r = (uint32_t)(x >> 31); ca = x < 0; } else { r = (uint32_t)(x >> n); ca = (x < 0 && n && (xu & ((1u << n) - 1))) ? 1 : 0; }
  c->xer = (c->xer & ~0x20000000u) | (ca << 29); return r; }
/* ---- floating point / paired singles (build with -ffp-contract=off so a*c+b rounds like the Gekko model) ---- */
static inline uint64_t DB(double x) { uint64_t b; memcpy(&b, &x, 8); return b; }
static inline double BD(uint64_t b) { double x; memcpy(&x, &b, 8); return x; }
static inline double FR(double x) { return (double)(float)x; }
static inline uint32_t F32BITS(double x) { uint64_t b = DB(x);
  if (((b >> 52) & 0x7ff) == 0x7ff && (b & 0xfffffffffffffull)) return ((uint32_t)(b >> 63) << 31) | 0x7fc00000u | (uint32_t)((b >> 29) & 0x3fffff);
  float f = (float)x; uint32_t u; memcpy(&u, &f, 4); return u; }
static inline double LDF32(uint32_t a) { uint32_t u = LD32(a); float f; memcpy(&f, &u, 4); return f; }
static inline double LDF64(uint32_t a) { if (!FAST(a)) { uint64_t h = LD32(a); return BD(h << 32 | LD32(a + 4)); } uint64_t u; memcpy(&u, ppc_mem + PHYS(a), 8); return BD(__builtin_bswap64(u)); }
static inline void STF64(uint32_t a, double x) { if (!FAST(a)) { ST32(a, (uint32_t)(DB(x) >> 32)); ST32(a + 4, (uint32_t)DB(x)); return; } uint64_t u = __builtin_bswap64(DB(x)); memcpy(ppc_mem + PHYS(a), &u, 8); }
static inline void CMPF(CPU *c, int f, double x, double y) { SETCR(c, f, x < y ? 8 : x > y ? 4 : x == y ? 2 : 1); }
static inline double FCTIW(double x, int z) { int32_t v;
  if (x != x) v = INT32_MIN; else { double t = z ? trunc(x) : nearbyint(x); v = t >= 2147483647.0 ? INT32_MAX : t <= -2147483648.0 ? INT32_MIN : (int32_t)t; }
  return BD(0xfff8000000000000ull | (uint32_t)v); }
static inline int SX6(uint32_t s) { return (int)((int32_t)(s << 26) >> 26); }
static inline uint32_t QSIZE(uint32_t t) { return t & 4 ? (t & 1 ? 2 : 1) : 4; }
static inline double DQ(uint32_t a, uint32_t t, uint32_t s) {
  if (t < 4) return LDF32(a);
  int32_t v = t == 4 ? (int32_t)LD8(a) : t == 5 ? (int32_t)LD16(a) : t == 6 ? (int32_t)(int8_t)LD8(a) : (int32_t)(int16_t)LD16(a);
  return ldexp((double)v, -SX6(s)); }
static inline void Q(uint32_t a, uint32_t t, uint32_t s, double x) {
  if (t < 4) { ST32(a, F32BITS(x)); return; }
  double y = ldexp(x, SX6(s)), lo = t == 4 ? 0 : t == 5 ? 0 : t == 6 ? -128 : -32768, hi = t == 4 ? 255 : t == 5 ? 65535 : t == 6 ? 127 : 32767;
  y = y != y ? 0 : trunc(fmin(hi, fmax(lo, y)));
  if (t & 1) ST16(a, (uint32_t)(int32_t)y); else ST8(a, (uint32_t)(int32_t)y); }
static inline void PSQ_L(CPU *c, int d, uint32_t a, int w, uint32_t g) { uint32_t t = (g >> 16) & 7, s = (g >> 24) & 63;
  double x = DQ(a, t, s), y = w ? 1.0 : DQ(a + QSIZE(t), t, s); c->f[d][0] = x; c->f[d][1] = y; }
static inline void PSQ_ST(CPU *c, int d, uint32_t a, int w, uint32_t g) { uint32_t t = g & 7, s = (g >> 8) & 63;
  Q(a, t, s, c->f[d][0]); if (!w) Q(a + QSIZE(t), t, s, c->f[d][1]); }
`;

const hex = (v) => '0x' + (v >>> 0).toString(16) + 'u';
export const fname = (a) => 'f_' + (a >>> 0).toString(16).padStart(8, '0');

// Translate one instruction to C. Returns null if unsupported. `R(n)` reads a GPR, `A0` = rA or 0.
function insn(i, ctx) {
  const r = (n) => `c->r[${n}]`, A0 = i.a ? r(i.a) : '0u';
  const SI = i.immC ? `(uint32_t)(int32_t)(int16_t)(${i.immC})` : hex(i.simm), UI = i.immC ? `((uint32_t)(${i.immC}) & 0xffffu)` : hex(i.uimm);
  const SIH = i.immC ? `(${SI} << 16)` : hex(i.simm << 16), UIH = i.immC ? `(${UI} << 16)` : hex(i.uimm << 16);
  const ea = `(${A0} + ${SI})`, eax = `(${A0} + ${r(i.b)})`;
  const set = (dst, expr, rc = i.rc) => `{ uint32_t t = ${expr}; ${r(dst)} = t;${rc ? ' REC(c, t);' : ''} }`;
  const D = i.d, Aa = i.a, B = i.b;
  switch (i.op) {
    case 'addi': return set(D, `${A0} + ${SI}`, 0);
    case 'addis': return set(D, `${A0} + ${SIH}`, 0);
    case 'addic': return set(D, `ADD3(c, ${r(Aa)}, ${SI}, 0)`, 0);
    case 'addic.': return set(D, `ADD3(c, ${r(Aa)}, ${SI}, 0)`, 1);
    case 'subfic': return set(D, `ADD3(c, ~${r(Aa)}, ${SI}, 1)`, 0);
    case 'mulli': return set(D, `${r(Aa)} * ${SI}`, 0);
    case 'add': return set(D, `${r(Aa)} + ${r(B)}`);
    case 'addc': return set(D, `ADD3(c, ${r(Aa)}, ${r(B)}, 0)`);
    case 'adde': return set(D, `ADD3(c, ${r(Aa)}, ${r(B)}, CA(c))`);
    case 'addze': return set(D, `ADD3(c, ${r(Aa)}, 0, CA(c))`);
    case 'addme': return set(D, `ADD3(c, ${r(Aa)}, 0xffffffffu, CA(c))`);
    case 'subf': return set(D, `${r(B)} - ${r(Aa)}`);
    case 'subfc': return set(D, `ADD3(c, ~${r(Aa)}, ${r(B)}, 1)`);
    case 'subfe': return set(D, `ADD3(c, ~${r(Aa)}, ${r(B)}, CA(c))`);
    case 'subfze': return set(D, `ADD3(c, ~${r(Aa)}, 0, CA(c))`);
    case 'subfme': return set(D, `ADD3(c, ~${r(Aa)}, 0xffffffffu, CA(c))`);
    case 'neg': return set(D, `0u - ${r(Aa)}`);
    case 'mullw': return set(D, `${r(Aa)} * ${r(B)}`);
    case 'mulhw': return set(D, `(uint32_t)(((int64_t)(int32_t)${r(Aa)} * (int32_t)${r(B)}) >> 32)`);
    case 'mulhwu': return set(D, `(uint32_t)(((uint64_t)${r(Aa)} * ${r(B)}) >> 32)`);
    case 'divw': return set(D, `DIVW((int32_t)${r(Aa)}, (int32_t)${r(B)})`);
    case 'divwu': return set(D, `DIVWU(${r(Aa)}, ${r(B)})`);
    case 'ori': return set(Aa, `${r(D)} | ${UI}`, 0);
    case 'oris': return set(Aa, `${r(D)} | ${UIH}`, 0);
    case 'xori': return set(Aa, `${r(D)} ^ ${UI}`, 0);
    case 'xoris': return set(Aa, `${r(D)} ^ ${UIH}`, 0);
    case 'andi.': return set(Aa, `${r(D)} & ${UI}`, 1);
    case 'andis.': return set(Aa, `${r(D)} & ${UIH}`, 1);
    case 'and': return set(Aa, `${r(D)} & ${r(B)}`);
    case 'andc': return set(Aa, `${r(D)} & ~${r(B)}`);
    case 'or': return set(Aa, `${r(D)} | ${r(B)}`);
    case 'orc': return set(Aa, `${r(D)} | ~${r(B)}`);
    case 'xor': return set(Aa, `${r(D)} ^ ${r(B)}`);
    case 'nor': return set(Aa, `~(${r(D)} | ${r(B)})`);
    case 'nand': return set(Aa, `~(${r(D)} & ${r(B)})`);
    case 'eqv': return set(Aa, `~(${r(D)} ^ ${r(B)})`);
    case 'extsb': return set(Aa, `(uint32_t)(int32_t)(int8_t)${r(D)}`);
    case 'extsh': return set(Aa, `(uint32_t)(int32_t)(int16_t)${r(D)}`);
    case 'cntlzw': return set(Aa, `(${r(D)} ? (uint32_t)__builtin_clz(${r(D)}) : 32u)`);
    case 'slw': return set(Aa, `((${r(B)} & 63) > 31 ? 0u : ${r(D)} << (${r(B)} & 63))`);
    case 'srw': return set(Aa, `((${r(B)} & 63) > 31 ? 0u : ${r(D)} >> (${r(B)} & 63))`);
    case 'sraw': return set(Aa, `SRAW(c, ${r(D)}, ${r(B)} & 63)`);
    case 'srawi': return set(Aa, `SRAW(c, ${r(D)}, ${B})`);
    case 'rlwinm': return set(Aa, `ROTL(${r(D)}, ${B}) & ${hex(mask(i.mb, i.me))}`);
    case 'rlwnm': return set(Aa, `ROTL(${r(D)}, ${r(B)}) & ${hex(mask(i.mb, i.me))}`);
    case 'rlwimi': { const m = mask(i.mb, i.me); return set(Aa, `(ROTL(${r(D)}, ${B}) & ${hex(m)}) | (${r(Aa)} & ${hex(~m)})`); }
    case 'cmpi': return `CMPS(c, ${i.crf}, (int32_t)${r(Aa)}, (int32_t)${SI});`;
    case 'cmpli': return `CMPU(c, ${i.crf}, ${r(Aa)}, ${UI});`;
    case 'cmp': return `CMPS(c, ${i.crf}, (int32_t)${r(Aa)}, (int32_t)${r(B)});`;
    case 'cmpl': return `CMPU(c, ${i.crf}, ${r(Aa)}, ${r(B)});`;
  }
  // loads and stores: [kind, width, signed, update, indexed]
  const LS = {
    lwz: ['l', 32, 0, 0, 0], lwzu: ['l', 32, 0, 1, 0], lwzx: ['l', 32, 0, 0, 1], lwzux: ['l', 32, 0, 1, 1],
    lbz: ['l', 8, 0, 0, 0], lbzu: ['l', 8, 0, 1, 0], lbzx: ['l', 8, 0, 0, 1], lbzux: ['l', 8, 0, 1, 1],
    lhz: ['l', 16, 0, 0, 0], lhzu: ['l', 16, 0, 1, 0], lhzx: ['l', 16, 0, 0, 1], lhzux: ['l', 16, 0, 1, 1],
    lha: ['l', 16, 1, 0, 0], lhau: ['l', 16, 1, 1, 0], lhax: ['l', 16, 1, 0, 1], lhaux: ['l', 16, 1, 1, 1],
    stw: ['s', 32, 0, 0, 0], stwu: ['s', 32, 0, 1, 0], stwx: ['s', 32, 0, 0, 1], stwux: ['s', 32, 0, 1, 1],
    stb: ['s', 8, 0, 0, 0], stbu: ['s', 8, 0, 1, 0], stbx: ['s', 8, 0, 0, 1], stbux: ['s', 8, 0, 1, 1],
    sth: ['s', 16, 0, 0, 0], sthu: ['s', 16, 0, 1, 0], sthx: ['s', 16, 0, 0, 1], sthux: ['s', 16, 0, 1, 1],
    lwarx: ['l', 32, 0, 0, 1],
  }[i.op];
  if (LS) {
    const [k, w, sg, up, ix] = LS, e = ix ? eax : ea;
    const upd = up ? ` ${r(Aa)} = e;` : '';
    if (k === 'l') { const v = sg ? `(uint32_t)(int32_t)(int16_t)LD16(e)` : `LD${w}(e)`; return `{ uint32_t e = ${e}; uint32_t v = ${v};${upd} ${r(D)} = v; }`; }
    return `{ uint32_t e = ${e}; ST${w}(e, ${r(D)});${upd} }`;
  }
  switch (i.op) {
    case 'lwbrx': return `${r(D)} = __builtin_bswap32(LD32(${eax}));`;
    case 'lhbrx': return `${r(D)} = __builtin_bswap16((uint16_t)LD16(${eax}));`;
    case 'stwbrx': return `ST32(${eax}, __builtin_bswap32(${r(D)}));`;
    case 'sthbrx': return `ST16(${eax}, __builtin_bswap16((uint16_t)${r(D)}));`;
    case 'lmw': return `{ uint32_t e = ${ea}; for (int k = ${D}; k < 32; k++, e += 4) c->r[k] = LD32(e); }`;
    case 'stmw': return `{ uint32_t e = ${ea}; for (int k = ${D}; k < 32; k++, e += 4) ST32(e, c->r[k]); }`;
    case 'dcbz': return `{ uint32_t e = ${eax} & ~31u; for (int k = 0; k < 32; k += 4) ST32(e + k, 0); }`;
    case 'stwcx.': return `ST32(${eax}, ${r(D)}); SETCR(c, 0, 2 | (c->xer >> 31));`;
    case 'mfspr': return `${r(D)} = ${i.spr === 8 ? 'c->lr' : i.spr === 9 ? 'c->ctr' : i.spr === 1 ? 'c->xer' : `c->spr[${i.spr}]`};`;
    case 'mtspr': return `${i.spr === 8 ? 'c->lr' : i.spr === 9 ? 'c->ctr' : i.spr === 1 ? 'c->xer' : `c->spr[${i.spr}]`} = ${r(D)};${i.spr === 22 ? ' c->decw++;' : i.spr === 923 ? ' ppc_lcdma(c);' : ''}`;
    case 'mfcr': return `${r(D)} = c->cr;`;
    case 'mtcrf': { let m = 0; for (let f = 0; f < 8; f++) if (i.crm & (0x80 >> f)) m |= 0xf << (28 - 4 * f);
      return `c->cr = (${r(D)} & ${hex(m)}) | (c->cr & ${hex(~m)});`; }
    case 'mcrf': return `SETCR(c, ${i.crf}, (c->cr >> ${28 - 4 * i.crfS}) & 0xf);`;
    case 'crand': case 'crandc': case 'creqv': case 'crnand': case 'crnor': case 'cror': case 'crorc': case 'crxor': {
      const x = `CRBIT(c, ${i.a})`, y = `CRBIT(c, ${i.b})`;
      const e = { crand: `${x} & ${y}`, crandc: `${x} & ~${y}`, creqv: `~(${x} ^ ${y})`, crnand: `~(${x} & ${y})`, crnor: `~(${x} | ${y})`, cror: `${x} | ${y}`, crorc: `${x} | ~${y}`, crxor: `${x} ^ ${y}` }[i.op];
      return `SETCRBIT(c, ${i.d}, ${e});`; }
    case 'mfmsr': return `${r(D)} = c->msr;`;
    case 'mftb': return `${r(D)} = ppc_mftb(c, ${i.spr});`;
    case 'sc': return `ppc_sc(c);`;
    case 'rfi': return `ppc_rfi(c); return;`;
    case 'mtmsr': return `c->msr = ${r(D)};`;
    case 'mtsr': return `c->sr[${i.a & 15}] = ${r(D)};`;
    case 'mtsrin': return `c->sr[${r(B)} >> 28] = ${r(D)};`;
    case 'mfsr': return `${r(D)} = c->sr[${i.a & 15}];`;
    case 'mfsrin': return `${r(D)} = c->sr[${r(B)} >> 28];`;
  }
  if (i.op === 'icbi') return `ppc_icbi(c, ${eax});`;
  if (NOPS.has(i.op)) return `/* ${i.op} */`;
  return fp(i, r, A0, ea, eax);
}

const SIGN = '0x8000000000000000ull';
function fp(i, r, A0, ea, eax) {
  const op = i.op, D = i.d, A = i.a, B = i.b, C = (i.w >>> 6) & 31;
  const f0 = (n) => `c->f[${n}][0]`, f1 = (n) => `c->f[${n}][1]`;
  const a0 = f0(A), a1 = f1(A), b0 = f0(B), b1 = f1(B), c0 = f0(C), c1 = f1(C);
  const fill = (e) => `{ double t = ${e}; ${f0(D)} = t; ${f1(D)} = t; }`;
  const ps = (e0, e1) => `{ double x = ${e0}, y = ${e1}; ${f0(D)} = x; ${f1(D)} = y; }`;
  const bits = (n, sl, e) => `c->f[${n}][${sl}] = BD(${e});`;
  const mem = () => { const a = op.endsWith('x') ? eax : ea, u = /u/.test(op.slice(2)); return [a, u]; };
  const withEa = (body) => { const [a, u] = mem(); return `{ uint32_t e = ${a}; ${body}${u ? ` ${r(A)} = e;` : ''} }`; };
  switch (op) {
    case 'lfs': case 'lfsu': case 'lfsx': case 'lfsux': return withEa(fill('LDF32(e)'));
    case 'lfd': case 'lfdu': case 'lfdx': case 'lfdux': return withEa(`${f0(D)} = LDF64(e);`);
    case 'stfs': case 'stfsu': case 'stfsx': case 'stfsux': return withEa(`ST32(e, F32BITS(${f0(D)}));`);
    case 'stfd': case 'stfdu': case 'stfdx': case 'stfdux': return withEa(`STF64(e, ${f0(D)});`);
    case 'stfiwx': return `ST32(${eax}, (uint32_t)DB(${f0(D)}));`;
    case 'fadd': return `${f0(D)} = ${a0} + ${b0};`;
    case 'fsub': return `${f0(D)} = ${a0} - ${b0};`;
    case 'fmul': return `${f0(D)} = ${a0} * ${c0};`;
    case 'fdiv': return `${f0(D)} = ${a0} / ${b0};`;
    case 'fmadd': return `${f0(D)} = ${a0} * ${c0} + ${b0};`;
    case 'fmsub': return `${f0(D)} = ${a0} * ${c0} - ${b0};`;
    case 'fnmadd': return `${f0(D)} = -(${a0} * ${c0} + ${b0});`;
    case 'fnmsub': return `${f0(D)} = -(${a0} * ${c0} - ${b0});`;
    case 'fsel': return `${f0(D)} = ${a0} >= 0 ? ${c0} : ${b0};`;
    case 'frsqrte': return `${f0(D)} = 1.0 / sqrt(${b0});`;
    case 'fadds': return fill(`FR(${a0} + ${b0})`);
    case 'fsubs': return fill(`FR(${a0} - ${b0})`);
    case 'fmuls': return fill(`FR(${a0} * ${c0})`);
    case 'fdivs': return fill(`FR(${a0} / ${b0})`);
    case 'fmadds': return fill(`FR(${a0} * ${c0} + ${b0})`);
    case 'fmsubs': return fill(`FR(${a0} * ${c0} - ${b0})`);
    case 'fnmadds': return fill(`FR(-(${a0} * ${c0} + ${b0}))`);
    case 'fnmsubs': return fill(`FR(-(${a0} * ${c0} - ${b0}))`);
    case 'fres': return fill(`FR(1.0 / ${b0})`);
    case 'frsp': return fill(`FR(${b0})`);
    case 'fmr': return bits(D, 0, `DB(${b0})`);
    case 'fneg': return bits(D, 0, `DB(${b0}) ^ ${SIGN}`);
    case 'fabs': return bits(D, 0, `DB(${b0}) & ~${SIGN}`);
    case 'fnabs': return bits(D, 0, `DB(${b0}) | ${SIGN}`);
    case 'fctiw': return `${f0(D)} = FCTIW(${b0}, 0);`;
    case 'fctiwz': return `${f0(D)} = FCTIW(${b0}, 1);`;
    case 'fcmpu': case 'fcmpo': return `CMPF(c, ${i.crf}, ${a0}, ${b0});`;
    case 'mffs': return bits(D, 0, `0xfff8000000000000ull | c->fpscr`);
    case 'mtfsf': { const fm = (i.w >>> 17) & 0xff; let k = 0; for (let f = 0; f < 8; f++) if (fm & (0x80 >> f)) k |= 0xf << (28 - 4 * f);
      return `c->fpscr = (c->fpscr & ${'0x' + (~k >>> 0).toString(16)}u) | ((uint32_t)DB(${b0}) & ${'0x' + (k >>> 0).toString(16)}u);`; }
    case 'mtfsb0': return `c->fpscr &= ~${'0x' + (0x80000000 >>> D).toString(16)}u;`;
    case 'mtfsb1': return `c->fpscr |= ${'0x' + (0x80000000 >>> D).toString(16)}u;`;
    case 'mtfsfi': { const s = 28 - 4 * i.crf; return `c->fpscr = (c->fpscr & ~(0xfu << ${s})) | (${(i.w >>> 12) & 0xf}u << ${s});`; }
    case 'ps_add': return ps(`FR(${a0} + ${b0})`, `FR(${a1} + ${b1})`);
    case 'ps_sub': return ps(`FR(${a0} - ${b0})`, `FR(${a1} - ${b1})`);
    case 'ps_mul': return ps(`FR(${a0} * ${c0})`, `FR(${a1} * ${c1})`);
    case 'ps_div': return ps(`FR(${a0} / ${b0})`, `FR(${a1} / ${b1})`);
    case 'ps_madd': return ps(`FR(${a0} * ${c0} + ${b0})`, `FR(${a1} * ${c1} + ${b1})`);
    case 'ps_msub': return ps(`FR(${a0} * ${c0} - ${b0})`, `FR(${a1} * ${c1} - ${b1})`);
    case 'ps_nmadd': return ps(`FR(-(${a0} * ${c0} + ${b0}))`, `FR(-(${a1} * ${c1} + ${b1}))`);
    case 'ps_nmsub': return ps(`FR(-(${a0} * ${c0} - ${b0}))`, `FR(-(${a1} * ${c1} - ${b1}))`);
    case 'ps_sum0': return ps(`FR(${a0} + ${b1})`, c1);
    case 'ps_sum1': return ps(c0, `FR(${a0} + ${b1})`);
    case 'ps_muls0': return `{ double k = ${c0}; ${ps(`FR(${a0} * k)`, `FR(${a1} * k)`)} }`;
    case 'ps_muls1': return `{ double k = ${c1}; ${ps(`FR(${a0} * k)`, `FR(${a1} * k)`)} }`;
    case 'ps_madds0': return `{ double k = ${c0}; ${ps(`FR(${a0} * k + ${b0})`, `FR(${a1} * k + ${b1})`)} }`;
    case 'ps_madds1': return `{ double k = ${c1}; ${ps(`FR(${a0} * k + ${b0})`, `FR(${a1} * k + ${b1})`)} }`;
    case 'ps_sel': return ps(`${a0} >= 0 ? ${c0} : ${b0}`, `${a1} >= 0 ? ${c1} : ${b1}`);
    case 'ps_res': return ps(`FR(1.0 / ${b0})`, `FR(1.0 / ${b1})`);
    case 'ps_rsqrte': return ps(`FR(1.0 / sqrt(${b0}))`, `FR(1.0 / sqrt(${b1}))`);
    case 'ps_mr': return ps(b0, b1);
    case 'ps_neg': return `{ uint64_t x = DB(${b0}) ^ ${SIGN}, y = DB(${b1}) ^ ${SIGN}; ${f0(D)} = BD(x); ${f1(D)} = BD(y); }`;
    case 'ps_abs': return `{ uint64_t x = DB(${b0}) & ~${SIGN}, y = DB(${b1}) & ~${SIGN}; ${f0(D)} = BD(x); ${f1(D)} = BD(y); }`;
    case 'ps_nabs': return `{ uint64_t x = DB(${b0}) | ${SIGN}, y = DB(${b1}) | ${SIGN}; ${f0(D)} = BD(x); ${f1(D)} = BD(y); }`;
    case 'ps_merge00': case 'ps_merge01': case 'ps_merge10': case 'ps_merge11':
      return ps(op[8] === '0' ? a0 : a1, op[9] === '0' ? b0 : b1);
    case 'ps_cmpu0': case 'ps_cmpo0': return `CMPF(c, ${i.crf}, ${a0}, ${b0});`;
    case 'ps_cmpu1': case 'ps_cmpo1': return `CMPF(c, ${i.crf}, ${a1}, ${b1});`;
    case 'dcbz_l': return '/* dcbz_l */';
    case 'psq_l': case 'psq_lu': case 'psq_lx': case 'psq_lux': case 'psq_st': case 'psq_stu': case 'psq_stx': case 'psq_stux': {
      const idx = op.endsWith('x');
      const W = idx ? (i.w >>> 10) & 1 : (i.w >>> 15) & 1, I = idx ? (i.w >>> 7) & 7 : (i.w >>> 12) & 7;
      const a = idx ? eax : `(${A0} + ${'0x' + (((i.w << 20) >> 20) >>> 0).toString(16)}u)`;
      const fn = op.startsWith('psq_l') ? 'PSQ_L' : 'PSQ_ST';
      return `{ uint32_t e = ${a}; ${fn}(c, ${D}, e, ${W}, c->spr[${912 + I}]);${op.includes('u') ? ` ${r(A)} = e;` : ''} }`;
    }
  }
  return null;
}

// Branch condition for bc/bclr/bcctr (decrements CTR first when BO asks).
function cond(i) {
  const BO = i.d, parts = [];
  let pre = '';
  if (i.op !== 'bcctr' && !(BO & 4)) { pre = 'c->ctr--; '; parts.push(BO & 2 ? 'c->ctr == 0' : 'c->ctr != 0'); }
  if (!(BO & 16)) parts.push(`CRBIT(c, ${i.a}) == ${(BO >> 3) & 1}`);
  return { pre, test: parts.length ? parts.join(' && ') : '1' };
}

// Discover the body of the function at `entry`: follow fallthrough and intra-function branches.
export function discover(entry, read, isEntry, inText = () => true, decodeAt = (pc) => decode(read(pc), pc), tableTargets = () => []) {
  const seen = new Set(), leaders = new Set([entry]), work = [entry], falls = new Set();
  while (work.length) {
    let pc = work.pop();
    while (!seen.has(pc)) {
      if (pc !== entry && isEntry(pc)) { falls.add(pc); break; }   // runs into the next function
      if (!inText(pc)) break;
      seen.add(pc);
      const i = decodeAt(pc);
      if (i.op === 'b') {
        if (i.lk) { pc = (pc + 4) >>> 0; continue; }
        if (!isEntry(i.target)) { leaders.add(i.target); work.push(i.target); }
        break;
      }
      if (i.op === 'bc') {
        if (!i.lk) { leaders.add(i.target); work.push(i.target); }
        leaders.add((pc + 4) >>> 0); pc = (pc + 4) >>> 0; continue;
      }
      if (i.op === 'bclr' || i.op === 'bcctr') {
        if (i.op === 'bcctr' && !i.lk) for (const t of tableTargets()) { leaders.add(t); work.push(t); }   // switch statement
        if ((i.d & 0x14) === 0x14 && !i.lk) break;      // unconditional return / jump
        leaders.add((pc + 4) >>> 0); pc = (pc + 4) >>> 0; continue;
      }
      if (i.op === 'rfi') break;
      pc = (pc + 4) >>> 0;
    }
  }
  return { insns: [...seen].sort((x, y) => x - y), leaders, falls };
}

// Emit C for the given function entries. read(pc) -> instruction word.
// externs: Set of function entries emitted in other files. labels: Set of code addresses the data sections point at;
// those inside a function are the case labels of its `bctr` switches. ctrAddr: C expression giving CTR in the address
// space used here (REL code runs at a load address that differs from its generated one).
export function emitC(entries, read, { unimpl = new Map(), inText, decodeAt = (pc) => decode(read(pc), pc), externs = null, labels = null, ctrAddr = 'c->ctr & ~3u', header = '#include "ppc_rt.h"' } = {}) {
  const entrySet = new Set(entries.map((e) => e >>> 0)), isEntry = (a) => entrySet.has(a >>> 0) || (externs?.has(a >>> 0) ?? false);
  const usedExt = new Set(), callName = (t) => { if (!entrySet.has(t >>> 0)) usedExt.add(t >>> 0); return fname(t); };
  const bounds = labels ? [...new Set([...entrySet, ...(externs ?? [])])].sort((a, b) => a - b) : [], labelList = labels ? [...labels].sort((a, b) => a - b) : [];
  const above = (arr, v) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] > v) hi = m; else lo = m + 1; } return lo; };
  const out = [], protos = [];
  let count = 0;
  for (const entry of entries) {
    protos.push(`void ${fname(entry)}(CPU *c);`);
    const end = bounds[above(bounds, entry)] ?? Infinity;
    const cases = labelList.slice(above(labelList, entry), above(labelList, end - 1));
    const { insns, leaders, falls } = discover(entry, read, isEntry, inText, decodeAt, () => cases);
    const body = [], have = new Set(insns), sites = new Set();
    let prev = null;
    // backward branches poll ppc_tick (interrupts); after anything that can switch threads, a pending resume pc
    // (set by a context load) is dispatched to the matching resume site in this function or returned upward
    const CHK = ' if (c->resume) goto RESUME_;';
    const back = (pc, t) => { sites.add(t); return `if (--c->tick <= 0) { ppc_tick(c, ${hex(t)});${CHK} } goto L_${t.toString(16)};`; };
    const jump = (t, pc) => have.has(t) ? (t <= pc ? `{ ${back(pc, t)} }` : `goto L_${t.toString(16)};`) : isEntry(t) ? `{ ${callName(t)}(c); return; }` : `{ ppc_call(c, ${hex(t)}); return; }`;
    for (const pc of insns) {
      if (leaders.has(pc)) body.push(`L_${pc.toString(16)}:;`);
      const i = decodeAt(pc); count++;
      const next = (pc + 4) >>> 0;
      let s;
      if (i.dynTarget && (i.op === 'b' || i.op === 'bc')) {     // branch into another REL module: resolved at run time
        const { pre, test } = i.op === 'bc' ? cond(i) : { pre: '', test: '1' };
        s = i.lk ? `${pre}c->lr = ${hex(next)}; if (${test}) ppc_call(c, ${i.dynTarget});${CHK}` : `${pre}if (${test}) { ppc_call(c, ${i.dynTarget}); return; }`;
      } else if (i.op === 'b') {
        if (i.lk) s = `c->lr = ${hex(next)}; ${isEntry(i.target) ? `${callName(i.target)}(c)` : `ppc_call(c, ${hex(i.target)})`};${CHK}`;
        else s = jump(i.target, pc);
      } else if (i.op === 'bc') {
        const { pre, test } = cond(i);
        s = i.lk ? `${pre}c->lr = ${hex(next)}; if (${test}) ppc_call(c, ${hex(i.target)});${CHK}` : `${pre}if (${test}) ${jump(i.target, pc)}`;
      } else if (i.op === 'bclr' || i.op === 'bcctr') {
        const { pre, test } = cond(i), tgt = i.op === 'bclr' ? 'c->lr' : 'c->ctr';
        if (i.lk) s = `${pre}if (${test}) { uint32_t t = ${tgt} & ~3u; c->lr = ${hex(next)}; ppc_call(c, t); }${CHK}`;
        else if (i.op === 'bclr') s = `${pre}if (${test}) return;`;
        else {
          const sw = cases.filter((t) => have.has(t)).map((t) => `case ${hex(t)}: goto L_${t.toString(16)};`).join(' ');
          s = `${pre}if (${test}) { ${sw ? `switch (${ctrAddr}) { ${sw} } ` : ''}ppc_call(c, c->ctr & ~3u); return; }`;
        }
      } else {
        s = insn(i, {});
        if (i.op === 'sc' || i.op === 'mtmsr') s += CHK;
        if (s === null) { const w = i.w >>> 0, k = i.op ?? '?' + (w >>> 26) + ([4, 19, 31, 59, 63].includes(w >>> 26) ? '/' + (w >>> 1 & 1023) : ''); unimpl.set(k, (unimpl.get(k) ?? 0) + 1); s = `ppc_unimpl(c, ${hex(pc)}, ${hex(i.w)});`; }
      }
      if (i.lk && (i.op === 'b' || i.op === 'bc' || i.op === 'bclr' || i.op === 'bcctr') || i.op === 'sc' || i.op === 'mtmsr') { sites.add(next); leaders.add(next); }
      body.push('  ' + s);
      if (falls.has(next)) body.push(`  ${callName(next)}(c); return;`);
      prev = pc;
    }
    const last = insns[insns.length - 1];
    const disp = [...sites].filter((t) => have.has(t)).map((t) => `case ${hex(t)}: c->resume = 0; goto L_${t.toString(16)};`).join(' ');
    const tail = body.some((l) => l.includes('RESUME_')) ? `\n  return;\nRESUME_:\n  switch (c->resume) { ${disp} default: return; }` : '';
    const first = insns.length && insns[0] !== entry ? `  goto L_${entry.toString(16)};\n` : '';     // a loop can reach back to code before the entry
    out.push(`void ${fname(entry)}(CPU *c) {\n${first}${body.join('\n')}\n  (void)0; /* end ${(last ?? entry).toString(16)} */${tail}\n}\n`);
  }
  for (const e of usedExt) protos.push(`void ${fname(e)}(CPU *c);`);
  return { code: `${header}\n${protos.join('\n')}\n\n${out.join('\n')}`, count, unimpl };
}
