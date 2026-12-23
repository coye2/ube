/* Interpreter fallback: runs guest code that has no generated C function (the exception vectors OSInit copies to
 * low RAM, a jump into the middle of a function). Calls into generated code whenever the target has a function.
 * Fuzzed against the JS reference interpreter by test/c-fuzz.mjs and test/c-fuzz-fp.mjs. */
#include "ppc_rt.h"

int ppc_has_fn(uint32_t addr);

static uint32_t mask(uint32_t mb, uint32_t me) {
  uint32_t a = 0xffffffffu >> mb, b = 0xffffffffu << (31 - me);
  return mb <= me ? a & b : a | b;
}
static uint64_t f_bits(double x) { return DB(x); }

/* floating point / paired singles; returns 0 when the instruction is unknown */
static int fp(CPU *c, uint32_t w) {
  const uint32_t op = w >> 26, D = (w >> 21) & 31, A = (w >> 16) & 31, B = (w >> 11) & 31, C = (w >> 6) & 31;
  const uint32_t x5 = (w >> 1) & 31, x6 = (w >> 1) & 63, x10 = (w >> 1) & 0x3ff;
  const uint32_t A0 = A ? c->r[A] : 0;
  const uint64_t SG = 0x8000000000000000ull;
  const double a0 = c->f[A][0], a1 = c->f[A][1], b0 = c->f[B][0], b1 = c->f[B][1], c0 = c->f[C][0], c1 = c->f[C][1];
#define FILL(e) do { double t_ = (e); c->f[D][0] = t_; c->f[D][1] = t_; return 1; } while (0)
#define PS(x, y) do { double x_ = (x), y_ = (y); c->f[D][0] = x_; c->f[D][1] = y_; return 1; } while (0)
#define ONE(e) do { c->f[D][0] = (e); return 1; } while (0)
  if (op >= 48 && op <= 55) {
    uint32_t e = A0 + (uint32_t)(int32_t)(int16_t)w;
    switch (op & ~1u) {
      case 48: c->f[D][0] = c->f[D][1] = LDF32(e); break;
      case 50: c->f[D][0] = LDF64(e); break;
      case 52: ST32(e, F32BITS(c->f[D][0])); break;
      default: STF64(e, c->f[D][0]); break;
    }
    if (op & 1) c->r[A] = e;
    return 1;
  }
  if (op == 56 || op == 57 || op == 60 || op == 61) {
    uint32_t e = A0 + (uint32_t)((int32_t)(w << 20) >> 20), g = c->spr[912 + ((w >> 12) & 7)], W = (w >> 15) & 1;
    if (op < 60) PSQ_L(c, D, e, W, g); else PSQ_ST(c, D, e, W, g);
    if (op & 1) c->r[A] = e;
    return 1;
  }
  if (op == 31) {
    uint32_t e = A0 + c->r[B];
    switch (x10) {
      case 535: case 567: c->f[D][0] = c->f[D][1] = LDF32(e); break;
      case 599: case 631: c->f[D][0] = LDF64(e); break;
      case 663: case 695: ST32(e, F32BITS(c->f[D][0])); break;
      case 727: case 759: STF64(e, c->f[D][0]); break;
      case 983: ST32(e, (uint32_t)DB(c->f[D][0])); return 1;
      default: return 0;
    }
    if (x10 & 32) c->r[A] = e;
    return 1;
  }
  if (op == 63) {
    if (x5 >= 16) switch (x5) {
      case 18: ONE(a0 / b0); case 20: ONE(a0 - b0); case 21: ONE(a0 + b0); case 23: ONE(a0 >= 0 ? c0 : b0);
      case 25: ONE(a0 * c0); case 26: ONE(1.0 / sqrt(b0)); case 28: ONE(a0 * c0 - b0); case 29: ONE(a0 * c0 + b0);
      case 30: ONE(-(a0 * c0 - b0)); case 31: ONE(-(a0 * c0 + b0)); default: return 0;
    }
    switch (x10) {
      case 0: case 32: CMPF(c, D >> 2, a0, b0); return 1;
      case 12: FILL(FR(b0));
      case 14: ONE(FCTIW(b0, 0)); case 15: ONE(FCTIW(b0, 1));
      case 38: c->fpscr |= 0x80000000u >> D; return 1;
      case 70: c->fpscr &= ~(0x80000000u >> D); return 1;
      case 40: ONE(BD(f_bits(b0) ^ SG)); case 72: ONE(b0); case 136: ONE(BD(f_bits(b0) | SG)); case 264: ONE(BD(f_bits(b0) & ~SG));
      case 134: { int s = 28 - 4 * (int)(D >> 2); c->fpscr = (c->fpscr & ~(0xfu << s)) | (((w >> 12) & 15) << s); return 1; }
      case 583: ONE(BD(0xfff8000000000000ull | c->fpscr));
      case 711: { uint32_t fm = (w >> 17) & 0xff, k = 0; for (int f = 0; f < 8; f++) if (fm & (0x80u >> f)) k |= 0xfu << (28 - 4 * f);
        c->fpscr = (c->fpscr & ~k) | ((uint32_t)DB(b0) & k); return 1; }
      default: return 0;
    }
  }
  if (op == 59) switch (x5) {
    case 18: FILL(FR(a0 / b0)); case 20: FILL(FR(a0 - b0)); case 21: FILL(FR(a0 + b0)); case 24: FILL(FR(1.0 / b0));
    case 25: FILL(FR(a0 * c0)); case 28: FILL(FR(a0 * c0 - b0)); case 29: FILL(FR(a0 * c0 + b0));
    case 30: FILL(FR(-(a0 * c0 - b0))); case 31: FILL(FR(-(a0 * c0 + b0))); default: return 0;
  }
  if (op != 4) return 0;
  switch (x5) {
    case 10: PS(FR(a0 + b1), c1); case 11: PS(c0, FR(a0 + b1));
    case 12: PS(FR(a0 * c0), FR(a1 * c0)); case 13: PS(FR(a0 * c1), FR(a1 * c1));
    case 14: PS(FR(a0 * c0 + b0), FR(a1 * c0 + b1)); case 15: PS(FR(a0 * c1 + b0), FR(a1 * c1 + b1));
    case 18: PS(FR(a0 / b0), FR(a1 / b1)); case 20: PS(FR(a0 - b0), FR(a1 - b1)); case 21: PS(FR(a0 + b0), FR(a1 + b1));
    case 23: PS(a0 >= 0 ? c0 : b0, a1 >= 0 ? c1 : b1); case 24: PS(FR(1.0 / b0), FR(1.0 / b1)); case 25: PS(FR(a0 * c0), FR(a1 * c1));
    case 26: PS(FR(1.0 / sqrt(b0)), FR(1.0 / sqrt(b1)));
    case 28: PS(FR(a0 * c0 - b0), FR(a1 * c1 - b1)); case 29: PS(FR(a0 * c0 + b0), FR(a1 * c1 + b1));
    case 30: PS(FR(-(a0 * c0 - b0)), FR(-(a1 * c1 - b1))); case 31: PS(FR(-(a0 * c0 + b0)), FR(-(a1 * c1 + b1)));
    default: break;
  }
  if (x6 == 6 || x6 == 7 || x6 == 38 || x6 == 39) {
    uint32_t e = A0 + c->r[B], g = c->spr[912 + ((w >> 7) & 7)], W = (w >> 10) & 1;
    if (x6 & 1) PSQ_ST(c, D, e, W, g); else PSQ_L(c, D, e, W, g);
    if (x6 & 32) c->r[A] = e;
    return 1;
  }
  switch (x10) {
    case 0: case 32: CMPF(c, D >> 2, a0, b0); return 1;
    case 64: case 96: CMPF(c, D >> 2, a1, b1); return 1;
    case 40: PS(BD(DB(b0) ^ SG), BD(DB(b1) ^ SG)); case 72: PS(b0, b1);
    case 136: PS(BD(DB(b0) | SG), BD(DB(b1) | SG)); case 264: PS(BD(DB(b0) & ~SG), BD(DB(b1) & ~SG));
    case 528: PS(a0, b0); case 560: PS(a0, b1); case 592: PS(a1, b0); case 624: PS(a1, b1);
    case 1014: return 1;                                    /* dcbz_l */
    default: return 0;
  }
}

/* one integer / memory / system instruction (not a branch); returns 0 when unknown */
static int step(CPU *c, uint32_t w) {
  const uint32_t op = w >> 26, D = (w >> 21) & 31, A = (w >> 16) & 31, B = (w >> 11) & 31, ui = w & 0xffff, crf = D >> 2;
  const uint32_t si = (uint32_t)(int32_t)(int16_t)w, A0 = A ? c->r[A] : 0, S = c->r[D], ea = A0 + si;
  uint32_t v;
#define LOAD(e, x) do { uint32_t e_ = (e); v = (x); if (up) c->r[A] = e_; c->r[D] = v; return 1; } while (0)
  switch (op) {
    case 3: return 1;                                        /* twi */
    case 7: c->r[D] = c->r[A] * si; return 1;
    case 8: c->r[D] = ADD3(c, ~c->r[A], si, 1); return 1;
    case 10: CMPU(c, crf, c->r[A], ui); return 1;
    case 11: CMPS(c, crf, (int32_t)c->r[A], (int32_t)si); return 1;
    case 12: c->r[D] = ADD3(c, c->r[A], si, 0); return 1;
    case 13: v = ADD3(c, c->r[A], si, 0); c->r[D] = v; REC(c, v); return 1;
    case 14: c->r[D] = ea; return 1;
    case 15: c->r[D] = A0 + (ui << 16); return 1;
    case 20: { uint32_t m = mask((w >> 6) & 31, (w >> 1) & 31); v = (ROTL(S, B) & m) | (c->r[A] & ~m); goto logic; }
    case 21: v = ROTL(S, B) & mask((w >> 6) & 31, (w >> 1) & 31); goto logic;
    case 23: v = ROTL(S, c->r[B]) & mask((w >> 6) & 31, (w >> 1) & 31); goto logic;
    case 24: c->r[A] = S | ui; return 1;
    case 25: c->r[A] = S | ui << 16; return 1;
    case 26: c->r[A] = S ^ ui; return 1;
    case 27: c->r[A] = S ^ ui << 16; return 1;
    case 28: c->r[A] = v = S & ui; REC(c, v); return 1;
    case 29: c->r[A] = v = S & ui << 16; REC(c, v); return 1;
    case 46: for (uint32_t k = D, e = ea; k < 32; k++, e += 4) c->r[k] = LD32(e); return 1;
    case 47: for (uint32_t k = D, e = ea; k < 32; k++, e += 4) ST32(e, c->r[k]); return 1;
    default: break;
  }
  if (op >= 32 && op <= 45) {
    const int up = op & 1;
    switch (op & ~1u) {
      case 32: LOAD(ea, LD32(e_)); case 34: LOAD(ea, LD8(e_)); case 40: LOAD(ea, LD16(e_));
      case 42: LOAD(ea, (uint32_t)(int32_t)(int16_t)LD16(e_));
      case 36: ST32(ea, S); break; case 38: ST8(ea, S); break; default: ST16(ea, S); break;
    }
    if (up) c->r[A] = ea;
    return 1;
  }
  if (op == 19) {
    const uint32_t x = (w >> 1) & 0x3ff;
    if (x == 150) return 1;                                  /* isync */
    if (x == 0) { SETCR(c, crf, (c->cr >> (28 - 4 * ((w >> 18) & 7))) & 15); return 1; }
    const uint32_t p = CRBIT(c, A), q = CRBIT(c, B);
    switch (x) {
      case 257: v = p & q; break; case 129: v = p & ~q; break; case 289: v = ~(p ^ q); break; case 225: v = ~(p & q); break;
      case 33: v = ~(p | q); break; case 449: v = p | q; break; case 417: v = p | ~q; break; case 193: v = p ^ q; break;
      default: return 0;
    }
    SETCRBIT(c, D, v); return 1;
  }
  if (op != 31) return fp(c, w);
  uint32_t xo = (w >> 1) & 0x3ff;
  const uint32_t a = c->r[A], b = c->r[B], ex = A0 + b, spr = A | B << 5;
  const int up = (xo >> 5) & 1;
  switch (xo) { case 520: case 522: case 523: case 552: case 587: case 616: case 648: case 650: case 712: case 714: case 744: case 746:
    case 747: case 778: case 971: case 1003: xo -= 512; default: break; }   /* OE=1 forms: XER[OV] is not modelled */
  switch (xo) {
    /* arithmetic: result to rD */
    case 266: v = a + b; goto arith; case 10: v = ADD3(c, a, b, 0); goto arith; case 138: v = ADD3(c, a, b, CA(c)); goto arith;
    case 202: v = ADD3(c, a, 0, CA(c)); goto arith; case 234: v = ADD3(c, a, 0xffffffffu, CA(c)); goto arith;
    case 40: v = b - a; goto arith; case 8: v = ADD3(c, ~a, b, 1); goto arith; case 136: v = ADD3(c, ~a, b, CA(c)); goto arith;
    case 200: v = ADD3(c, ~a, 0, CA(c)); goto arith; case 232: v = ADD3(c, ~a, 0xffffffffu, CA(c)); goto arith;
    case 104: v = 0u - a; goto arith; case 235: v = a * b; goto arith;
    case 75: v = (uint32_t)(((int64_t)(int32_t)a * (int32_t)b) >> 32); goto arith; case 11: v = (uint32_t)(((uint64_t)a * b) >> 32); goto arith;
    case 491: v = DIVW((int32_t)a, (int32_t)b); goto arith; case 459: v = DIVWU(a, b); goto arith;
    /* logic: result to rA */
    case 28: v = S & b; goto logic; case 60: v = S & ~b; goto logic; case 444: v = S | b; goto logic; case 412: v = S | ~b; goto logic;
    case 316: v = S ^ b; goto logic; case 124: v = ~(S | b); goto logic; case 476: v = ~(S & b); goto logic; case 284: v = ~(S ^ b); goto logic;
    case 954: v = (uint32_t)(int32_t)(int8_t)S; goto logic; case 922: v = (uint32_t)(int32_t)(int16_t)S; goto logic;
    case 26: v = S ? (uint32_t)__builtin_clz(S) : 32; goto logic;
    case 24: v = (b & 63) > 31 ? 0 : S << (b & 63); goto logic; case 536: v = (b & 63) > 31 ? 0 : S >> (b & 63); goto logic;
    case 792: v = SRAW(c, S, b & 63); goto logic; case 824: v = SRAW(c, S, B); goto logic;
    case 0: CMPS(c, crf, (int32_t)a, (int32_t)b); return 1; case 32: CMPU(c, crf, a, b); return 1;
    /* memory */
    case 23: case 55: LOAD(ex, LD32(e_)); case 87: case 119: LOAD(ex, LD8(e_)); case 279: case 311: LOAD(ex, LD16(e_));
    case 343: case 375: LOAD(ex, (uint32_t)(int32_t)(int16_t)LD16(e_)); case 20: c->r[D] = LD32(ex); return 1;
    case 534: c->r[D] = __builtin_bswap32(LD32(ex)); return 1; case 790: c->r[D] = __builtin_bswap16((uint16_t)LD16(ex)); return 1;
    case 662: ST32(ex, __builtin_bswap32(S)); return 1; case 918: ST16(ex, __builtin_bswap16((uint16_t)S)); return 1;
    case 151: case 183: ST32(ex, S); if (up) c->r[A] = ex; return 1;
    case 215: case 247: ST8(ex, S); if (up) c->r[A] = ex; return 1;
    case 407: case 439: ST16(ex, S); if (up) c->r[A] = ex; return 1;
    case 150: ST32(ex, S); SETCR(c, 0, 2 | c->xer >> 31); return 1;
    case 1014: for (uint32_t k = 0; k < 32; k += 4) ST32((ex & ~31u) + k, 0); return 1;
    case 982: ppc_icbi(c, ex); return 1;
    /* system registers */
    case 339: c->r[D] = spr == 8 ? c->lr : spr == 9 ? c->ctr : spr == 1 ? c->xer : c->spr[spr]; return 1;
    case 467: if (spr == 8) c->lr = S; else if (spr == 9) c->ctr = S; else if (spr == 1) c->xer = S; else c->spr[spr] = S;
      if (spr == 22) c->decw++; else if (spr == 923) ppc_lcdma(c);
      return 1;
    case 19: c->r[D] = c->cr; return 1;
    case 144: { uint32_t m = 0; for (int f = 0; f < 8; f++) if ((w >> 12) & (0x80u >> f)) m |= 0xfu << (28 - 4 * f); c->cr = (S & m) | (c->cr & ~m); return 1; }
    case 83: c->r[D] = c->msr; return 1; case 146: c->msr = S; return 1;
    case 371: c->r[D] = ppc_mftb(c, spr); return 1;
    case 210: c->sr[A & 15] = S; return 1; case 242: c->sr[b >> 28] = S; return 1;
    case 595: c->r[D] = c->sr[A & 15]; return 1; case 659: c->r[D] = c->sr[b >> 28]; return 1;
    case 4: case 54: case 86: case 246: case 278: case 306: case 470: case 566: case 598: case 854: return 1;   /* traps, cache hints, barriers */
    default: return fp(c, w);
  }
arith: c->r[D] = v; if (w & 1) REC(c, v); return 1;
logic: c->r[A] = v; if (w & 1) REC(c, v); return 1;
}

/* Run from pc until the code returns to its caller. Same thread model as generated code: after anything that can
 * switch threads, a pending resume pc continues here if it is one of our own resume sites, else we return upward. */
void ppc_interp(CPU *c, uint32_t pc) {
  uint32_t sites[64]; unsigned ns = 0;
#define SITE(a) do { uint32_t s_ = (a); unsigned k_ = 0; while (k_ < ns && k_ < 64 && sites[k_] != s_) k_++; if (k_ >= ns || k_ == 64) sites[ns++ & 63] = s_; } while (0)
#define CHECK if (c->resume) goto resume
  for (;;) {
    const uint32_t w = LD32(pc), op = w >> 26, next = pc + 4;
    if (op == 16 || op == 18 || (op == 19 && (((w >> 1) & 0x3ff) == 16 || ((w >> 1) & 0x3ff) == 528))) {
      const uint32_t BO = (w >> 21) & 31, isctr = op == 19 && ((w >> 1) & 0x3ff) == 528, abs = (w & 2) ? 0 : pc;
      int take = 1;
      if (op != 18) {
        if (!isctr && !(BO & 4)) { c->ctr--; take = (c->ctr != 0) != !!(BO & 2); }
        if (!(BO & 16)) take = take && CRBIT(c, (w >> 16) & 31) == ((BO >> 3) & 1);
      }
      const uint32_t t = op == 18 ? abs + (uint32_t)((int32_t)(w << 6) >> 6 & ~3) : op == 16 ? abs + (uint32_t)((int32_t)(int16_t)w & ~3)
        : (isctr ? c->ctr : c->lr) & ~3u;
      if (w & 1) c->lr = next;
      if (!take) { pc = next; continue; }
      if (w & 1) { SITE(next); ppc_call(c, t); CHECK; pc = next; continue; }
      if (op == 19 && !isctr) return;                        /* blr */
      if (ppc_has_fn(t)) { ppc_call(c, t); return; }          /* tail call */
      if (t <= pc) { SITE(t); if (--c->tick <= 0) { ppc_tick(c, t); CHECK; } }
      pc = t; continue;
    }
    if (op == 19 && ((w >> 1) & 0x3ff) == 50) { ppc_rfi(c); return; }
    if (op == 17) { SITE(next); ppc_sc(c); CHECK; pc = next; continue; }
    if (!step(c, w)) { ppc_unimpl(c, pc, w); return; }
    if (op == 31 && ((w >> 1) & 0x3ff) == 146) { SITE(next); CHECK; }
    pc = next; continue;
  resume:
    for (unsigned k = 0; k < ns && k < 64; k++) if (sites[k] == c->resume) { pc = c->resume; c->resume = 0; goto again; }
    return;
  again:;
  }
}
