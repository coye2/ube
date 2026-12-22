// PowerPC -> C static recompiler (backend for native PC builds). Same decoder as the wasm recompiler;
// each guest function becomes one C function with a label per basic block. Integer core for now:
// unsupported instructions call ppc_unimpl(c, pc, word) so a build still links and the gap is visible.
import { decode, mask, NOPS } from './ppc.js';

export const RT_H = String.raw`#pragma once
#include <stdint.h>
#include <string.h>
typedef struct CPU {
  uint32_t r[32]; uint32_t lr, ctr, cr, xer, msr, pc;
  uint32_t spr[1024]; uint32_t sr[16];
} CPU;
extern uint8_t *ppc_mem;                       /* guest physical memory (RAM_MASK + 1 bytes) */
#define RAM_MASK 0x01ffffffu
void ppc_unimpl(CPU *c, uint32_t pc, uint32_t w);
void ppc_call(CPU *c, uint32_t target);        /* indirect call through the function table */
static inline uint32_t PHYS(uint32_t a) { return a & RAM_MASK; }
static inline uint32_t LD32(uint32_t a) { uint32_t v; memcpy(&v, ppc_mem + PHYS(a), 4); return __builtin_bswap32(v); }
static inline uint32_t LD16(uint32_t a) { uint16_t v; memcpy(&v, ppc_mem + PHYS(a), 2); return __builtin_bswap16(v); }
static inline uint32_t LD8(uint32_t a) { return ppc_mem[PHYS(a)]; }
static inline void ST32(uint32_t a, uint32_t v) { v = __builtin_bswap32(v); memcpy(ppc_mem + PHYS(a), &v, 4); }
static inline void ST16(uint32_t a, uint32_t v) { uint16_t h = __builtin_bswap16((uint16_t)v); memcpy(ppc_mem + PHYS(a), &h, 2); }
static inline void ST8(uint32_t a, uint32_t v) { ppc_mem[PHYS(a)] = (uint8_t)v; }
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
`;

const hex = (v) => '0x' + (v >>> 0).toString(16) + 'u';
export const fname = (a) => 'f_' + (a >>> 0).toString(16).padStart(8, '0');

// Translate one instruction to C. Returns null if unsupported. `R(n)` reads a GPR, `A0` = rA or 0.
function insn(i, ctx) {
  const r = (n) => `c->r[${n}]`, A0 = i.a ? r(i.a) : '0u';
  const ea = `(${A0} + ${hex(i.simm)})`, eax = `(${A0} + ${r(i.b)})`;
  const set = (dst, expr, rc = i.rc) => `{ uint32_t t = ${expr}; ${r(dst)} = t;${rc ? ' REC(c, t);' : ''} }`;
  const D = i.d, Aa = i.a, B = i.b;
  switch (i.op) {
    case 'addi': return set(D, `${A0} + ${hex(i.simm)}`, 0);
    case 'addis': return set(D, `${A0} + ${hex(i.simm << 16)}`, 0);
    case 'addic': return set(D, `ADD3(c, ${r(Aa)}, ${hex(i.simm)}, 0)`, 0);
    case 'addic.': return set(D, `ADD3(c, ${r(Aa)}, ${hex(i.simm)}, 0)`, 1);
    case 'subfic': return set(D, `ADD3(c, ~${r(Aa)}, ${hex(i.simm)}, 1)`, 0);
    case 'mulli': return set(D, `${r(Aa)} * ${hex(i.simm)}`, 0);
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
    case 'ori': return set(Aa, `${r(D)} | ${hex(i.uimm)}`, 0);
    case 'oris': return set(Aa, `${r(D)} | ${hex(i.uimm << 16)}`, 0);
    case 'xori': return set(Aa, `${r(D)} ^ ${hex(i.uimm)}`, 0);
    case 'xoris': return set(Aa, `${r(D)} ^ ${hex(i.uimm << 16)}`, 0);
    case 'andi.': return set(Aa, `${r(D)} & ${hex(i.uimm)}`, 1);
    case 'andis.': return set(Aa, `${r(D)} & ${hex(i.uimm << 16)}`, 1);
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
    case 'cmpi': return `CMPS(c, ${i.crf}, (int32_t)${r(Aa)}, ${i.simm});`;
    case 'cmpli': return `CMPU(c, ${i.crf}, ${r(Aa)}, ${hex(i.uimm)});`;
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
    case 'lmw': return `{ uint32_t e = ${ea}; for (int k = ${D}; k < 32; k++, e += 4) c->r[k] = LD32(e); }`;
    case 'stmw': return `{ uint32_t e = ${ea}; for (int k = ${D}; k < 32; k++, e += 4) ST32(e, c->r[k]); }`;
    case 'dcbz': return `{ uint32_t e = ${eax} & ~31u; for (int k = 0; k < 32; k += 4) ST32(e + k, 0); }`;
    case 'stwcx.': return `ST32(${eax}, ${r(D)}); SETCR(c, 0, 2 | (c->xer >> 31));`;
    case 'mfspr': return `${r(D)} = ${i.spr === 8 ? 'c->lr' : i.spr === 9 ? 'c->ctr' : i.spr === 1 ? 'c->xer' : `c->spr[${i.spr}]`};`;
    case 'mtspr': return `${i.spr === 8 ? 'c->lr' : i.spr === 9 ? 'c->ctr' : i.spr === 1 ? 'c->xer' : `c->spr[${i.spr}]`} = ${r(D)};`;
    case 'mfcr': return `${r(D)} = c->cr;`;
    case 'mtcrf': { let m = 0; for (let f = 0; f < 8; f++) if (i.crm & (0x80 >> f)) m |= 0xf << (28 - 4 * f);
      return `c->cr = (${r(D)} & ${hex(m)}) | (c->cr & ${hex(~m)});`; }
    case 'mcrf': return `SETCR(c, ${i.crf}, (c->cr >> ${28 - 4 * i.crfS}) & 0xf);`;
    case 'crand': case 'crandc': case 'creqv': case 'crnand': case 'crnor': case 'cror': case 'crorc': case 'crxor': {
      const x = `CRBIT(c, ${i.a})`, y = `CRBIT(c, ${i.b})`;
      const e = { crand: `${x} & ${y}`, crandc: `${x} & ~${y}`, creqv: `~(${x} ^ ${y})`, crnand: `~(${x} & ${y})`, crnor: `~(${x} | ${y})`, cror: `${x} | ${y}`, crorc: `${x} | ~${y}`, crxor: `${x} ^ ${y}` }[i.op];
      return `SETCRBIT(c, ${i.d}, ${e});`; }
    case 'mfmsr': return `${r(D)} = c->msr;`;
    case 'mtmsr': return `c->msr = ${r(D)};`;
    case 'mtsr': return `c->sr[${i.a & 15}] = ${r(D)};`;
    case 'mtsrin': return `c->sr[${r(B)} >> 28] = ${r(D)};`;
    case 'mfsr': return `${r(D)} = c->sr[${i.a & 15}];`;
    case 'mfsrin': return `${r(D)} = c->sr[${r(B)} >> 28];`;
  }
  if (NOPS.has(i.op)) return `/* ${i.op} */`;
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
export function discover(entry, read, isEntry, inText = () => true) {
  const seen = new Set(), leaders = new Set([entry]), work = [entry], falls = new Set();
  while (work.length) {
    let pc = work.pop();
    while (!seen.has(pc)) {
      if (pc !== entry && isEntry(pc)) { falls.add(pc); break; }   // runs into the next function
      if (!inText(pc)) break;
      seen.add(pc);
      const i = decode(read(pc), pc);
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
export function emitC(entries, read, { unimpl = new Map(), inText } = {}) {
  const entrySet = new Set(entries.map((e) => e >>> 0)), isEntry = (a) => entrySet.has(a >>> 0);
  const out = [], protos = [];
  let count = 0;
  for (const entry of entries) {
    protos.push(`void ${fname(entry)}(CPU *c);`);
    const { insns, leaders, falls } = discover(entry, read, isEntry, inText);
    const body = [], have = new Set(insns);
    let prev = null;
    const jump = (t) => have.has(t) ? `goto L_${t.toString(16)};` : isEntry(t) ? `{ ${fname(t)}(c); return; }` : `{ ppc_call(c, ${hex(t)}); return; }`;
    for (const pc of insns) {
      if (leaders.has(pc)) body.push(`L_${pc.toString(16)}:;`);
      const i = decode(read(pc), pc); count++;
      const next = (pc + 4) >>> 0;
      let s;
      if (i.op === 'b') {
        if (i.lk) s = `c->lr = ${hex(next)}; ${isEntry(i.target) ? `${fname(i.target)}(c)` : `ppc_call(c, ${hex(i.target)})`};`;
        else s = jump(i.target);
      } else if (i.op === 'bc') {
        const { pre, test } = cond(i);
        s = i.lk ? `${pre}c->lr = ${hex(next)}; if (${test}) ppc_call(c, ${hex(i.target)});` : `${pre}if (${test}) ${jump(i.target)}`;
      } else if (i.op === 'bclr' || i.op === 'bcctr') {
        const { pre, test } = cond(i), tgt = i.op === 'bclr' ? 'c->lr' : 'c->ctr';
        if (i.lk) s = `${pre}if (${test}) { uint32_t t = ${tgt} & ~3u; c->lr = ${hex(next)}; ppc_call(c, t); }`;
        else if (i.op === 'bclr') s = `${pre}if (${test}) return;`;
        else s = `${pre}if (${test}) { ppc_call(c, c->ctr & ~3u); return; }`;
      } else {
        s = insn(i, {});
        if (s === null) { unimpl.set(i.op ?? '?', (unimpl.get(i.op ?? '?') ?? 0) + 1); s = `ppc_unimpl(c, ${hex(pc)}, ${hex(i.w)});`; }
      }
      body.push('  ' + s);
      if (falls.has(next)) body.push(`  ${fname(next)}(c); return;`);
      prev = pc;
    }
    const last = insns[insns.length - 1];
    out.push(`void ${fname(entry)}(CPU *c) {\n${body.join('\n')}\n  (void)0; /* end ${(last ?? entry).toString(16)} */\n}\n`);
  }
  return { code: `#include "ppc_rt.h"\n${protos.join('\n')}\n\n${out.join('\n')}`, count, unimpl };
}
