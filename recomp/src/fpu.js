import { phys, STATE, S } from './ppc.js';
// Gekko floating point + paired singles: decode tables and reference-interpreter semantics.
// Registers are pairs (ps0, ps1) of doubles. Double ops (opcode 63) write ps0 only;
// single ops (59) and frsp/lfs write the rounded result to both slots, as on hardware (Dolphin).
// Not modelled yet: FPSCR exception/FPRF bits, CR1 for Rc=1 float ops, exact fres/frsqrte tables,
// true fused multiply-add rounding, non-default rounding modes.

export const OP63_A = { 18: 'fdiv', 20: 'fsub', 21: 'fadd', 23: 'fsel', 25: 'fmul', 26: 'frsqrte', 28: 'fmsub', 29: 'fmadd', 30: 'fnmsub', 31: 'fnmadd' };
export const OP63_X = { 0: 'fcmpu', 12: 'frsp', 14: 'fctiw', 15: 'fctiwz', 32: 'fcmpo', 38: 'mtfsb1', 40: 'fneg', 70: 'mtfsb0',
  72: 'fmr', 134: 'mtfsfi', 136: 'fnabs', 264: 'fabs', 583: 'mffs', 711: 'mtfsf' };
export const OP59_A = { 18: 'fdivs', 20: 'fsubs', 21: 'fadds', 24: 'fres', 25: 'fmuls', 28: 'fmsubs', 29: 'fmadds', 30: 'fnmsubs', 31: 'fnmadds' };
export const OP4_A = { 10: 'ps_sum0', 11: 'ps_sum1', 12: 'ps_muls0', 13: 'ps_muls1', 14: 'ps_madds0', 15: 'ps_madds1', 18: 'ps_div',
  20: 'ps_sub', 21: 'ps_add', 23: 'ps_sel', 24: 'ps_res', 25: 'ps_mul', 26: 'ps_rsqrte', 28: 'ps_msub', 29: 'ps_madd', 30: 'ps_nmsub', 31: 'ps_nmadd' };
export const OP4_X = { 0: 'ps_cmpu0', 32: 'ps_cmpo0', 40: 'ps_neg', 64: 'ps_cmpu1', 72: 'ps_mr', 96: 'ps_cmpo1', 136: 'ps_nabs', 264: 'ps_abs',
  528: 'ps_merge00', 560: 'ps_merge01', 592: 'ps_merge10', 624: 'ps_merge11', 1014: 'dcbz_l' };
export const OP4_Q = { 6: 'psq_lx', 7: 'psq_stx', 38: 'psq_lux', 39: 'psq_stux' };
export const FP_PRIMARY = { 48: 'lfs', 49: 'lfsu', 50: 'lfd', 51: 'lfdu', 52: 'stfs', 53: 'stfsu', 54: 'stfd', 55: 'stfdu',
  56: 'psq_l', 57: 'psq_lu', 60: 'psq_st', 61: 'psq_stu' };
export const FP_X31 = { 535: 'lfsx', 567: 'lfsux', 599: 'lfdx', 631: 'lfdux', 663: 'stfsx', 695: 'stfsux', 727: 'stfdx', 759: 'stfdux', 983: 'stfiwx' };

export function decodeFp(op6, w) {
  const x5 = (w >>> 1) & 31, x10 = (w >>> 1) & 0x3ff, x6 = (w >>> 1) & 63;
  if (op6 === 63) return x5 >= 16 ? OP63_A[x5] : OP63_X[x10];
  if (op6 === 59) return OP59_A[x5];
  if (op6 === 4) return OP4_A[x5] ?? OP4_Q[x6] ?? OP4_X[x10];
  return FP_PRIMARY[op6];
}

export const QSIZE = (t) => (t & 4 ? (t & 1 ? 2 : 1) : 4);
const QRANGE = { 4: [0, 255], 5: [0, 65535], 6: [-128, 127], 7: [-32768, 32767] };
const sx6 = (s) => (s << 26) >> 26;
// double -> single bits like the hardware: NaNs keep their sign and top payload bits (JS would canonicalise them)
const _cv = new DataView(new ArrayBuffer(8));
export function f32bits(bits64) {
  if ((bits64 & 0x7ff0000000000000n) === 0x7ff0000000000000n && (bits64 & 0xfffffffffffffn) !== 0n)
    return (Number(bits64 >> 63n) << 31 | 0x7fc00000 | Number((bits64 >> 29n) & 0x3fffffn)) >>> 0;
  _cv.setBigUint64(0, bits64); _cv.setFloat32(0, _cv.getFloat64(0)); return _cv.getUint32(0);
}
const fr = Math.fround;
const roundEven = (x) => { const r = Math.round(x); return (Math.abs(x % 1) === 0.5 && r % 2 !== 0) ? r - 1 : r; };

// FPR storage for the interpreter: raw little-endian bits, ps0 at r*16, ps1 at r*16+8.
export class Fprs {
  constructor() { this.v = new DataView(new ArrayBuffer(32 * 16)); }
  p0(r) { return this.v.getFloat64(r * 16, true); } p1(r) { return this.v.getFloat64(r * 16 + 8, true); }
  s0(r, x) { this.v.setFloat64(r * 16, x, true); } s1(r, x) { this.v.setFloat64(r * 16 + 8, x, true); }
  b0(r) { return this.v.getBigUint64(r * 16, true); } sb0(r, b) { this.v.setBigUint64(r * 16, BigInt.asUintN(64, b), true); }
  b1(r) { return this.v.getBigUint64(r * 16 + 8, true); } sb1(r, b) { this.v.setBigUint64(r * 16 + 8, BigInt.asUintN(64, b), true); }
  fill(r, x) { this.s0(r, x); this.s1(r, x); }
}

// Returns true when handled. `m` is the Interp (memory, gpr, cr helpers).
export function fpuStep(m, i) {
  const F = m.f, r = m.r, op = i.op, D = i.d, A = i.a, B = i.b, C = (i.w >>> 6) & 31;
  const A0 = A ? r[A] : 0;
  const ea = (A0 + i.simm) >>> 0, eax = (A0 + r[B]) >>> 0;
  const SIGN = 0x8000000000000000n;
  const cmpNib = (x, y) => (x < y ? 8 : x > y ? 4 : x === y ? 2 : 1);
  const a0 = () => F.p0(A), a1 = () => F.p1(A), b0 = () => F.p0(B), b1 = () => F.p1(B), c0 = () => F.p0(C), c1 = () => F.p1(C);
  const ldD = (a) => m.dv.getFloat64(phys(a)), stD = (a, x) => m.dv.setFloat64(phys(a), x);
  const gqr = (n) => m.dv.getUint32(STATE + S.SPR + (912 + n) * 4, true);
  const dq = (a, t, s) => {
    if (t < 4) return m.dv.getFloat32(phys(a));
    const v = t === 4 ? m.ld8(a) : t === 5 ? m.ld16(a) : t === 6 ? (m.ld8(a) << 24) >> 24 : (m.ld16(a) << 16) >> 16;
    return v * 2 ** -sx6(s);
  };
  const q = (a, t, s, x, xb) => {
    if (t < 4) { m.dv.setUint32(phys(a), f32bits(xb)); return; }
    let y = x * 2 ** sx6(s); const [lo, hi] = QRANGE[t];
    y = Number.isNaN(y) ? 0 : Math.trunc(Math.min(hi, Math.max(lo, y)));
    if (t & 1) m.st16(a, y); else m.st8(a, y);
  };
  switch (op) {
    case 'lfs': case 'lfsu': case 'lfsx': case 'lfsux': {
      const a = op.endsWith('x') ? eax : ea; F.fill(D, m.dv.getFloat32(phys(a))); if (op.includes('u')) r[A] = a; return true; }
    case 'lfd': case 'lfdu': case 'lfdx': case 'lfdux': {
      const a = op.endsWith('x') ? eax : ea; F.sb0(D, m.dv.getBigUint64(phys(a))); if (op.includes('u')) r[A] = a; return true; }
    case 'stfs': case 'stfsu': case 'stfsx': case 'stfsux': {
      const a = op.endsWith('x') ? eax : ea; m.dv.setUint32(phys(a), f32bits(F.b0(D))); if (op.includes('u')) r[A] = a; return true; }
    case 'stfd': case 'stfdu': case 'stfdx': case 'stfdux': {
      const a = op.endsWith('x') ? eax : ea; m.dv.setBigUint64(phys(a), F.b0(D)); if (op.includes('u')) r[A] = a; return true; }
    case 'stfiwx': m.st32(eax, Number(F.b0(D) & 0xffffffffn)); return true;
    // double arithmetic -> ps0
    case 'fadd': F.s0(D, a0() + b0()); return true;
    case 'fsub': F.s0(D, a0() - b0()); return true;
    case 'fmul': F.s0(D, a0() * c0()); return true;
    case 'fdiv': F.s0(D, a0() / b0()); return true;
    case 'fmadd': F.s0(D, a0() * c0() + b0()); return true;
    case 'fmsub': F.s0(D, a0() * c0() - b0()); return true;
    case 'fnmadd': F.s0(D, -(a0() * c0() + b0())); return true;
    case 'fnmsub': F.s0(D, -(a0() * c0() - b0())); return true;
    case 'fsel': F.s0(D, a0() >= 0 ? c0() : b0()); return true;
    case 'frsqrte': F.s0(D, 1 / Math.sqrt(b0())); return true;
    // single arithmetic -> both slots, rounded
    case 'fadds': F.fill(D, fr(a0() + b0())); return true;
    case 'fsubs': F.fill(D, fr(a0() - b0())); return true;
    case 'fmuls': F.fill(D, fr(a0() * c0())); return true;
    case 'fdivs': F.fill(D, fr(a0() / b0())); return true;
    case 'fmadds': F.fill(D, fr(a0() * c0() + b0())); return true;
    case 'fmsubs': F.fill(D, fr(a0() * c0() - b0())); return true;
    case 'fnmadds': F.fill(D, fr(-(a0() * c0() + b0()))); return true;
    case 'fnmsubs': F.fill(D, fr(-(a0() * c0() - b0()))); return true;
    case 'fres': F.fill(D, fr(1 / b0())); return true;
    case 'frsp': F.fill(D, fr(b0())); return true;
    // bitwise moves on ps0
    case 'fmr': F.sb0(D, F.b0(B)); return true;
    case 'fneg': F.sb0(D, F.b0(B) ^ SIGN); return true;
    case 'fabs': F.sb0(D, F.b0(B) & ~SIGN); return true;
    case 'fnabs': F.sb0(D, F.b0(B) | SIGN); return true;
    case 'fctiw': case 'fctiwz': {
      const x = b0(); let v;
      if (Number.isNaN(x)) v = -0x80000000;
      else { const t = op === 'fctiwz' ? Math.trunc(x) : roundEven(x); v = t >= 2147483647 ? 2147483647 : t <= -2147483648 ? -2147483648 : t; }
      F.sb0(D, 0xfff8000000000000n | BigInt(v >>> 0)); return true; }
    case 'fcmpu': case 'fcmpo': m.setcr(i.crf, cmpNib(a0(), b0())); return true;
    case 'mffs': F.sb0(D, 0xfff8000000000000n | BigInt(m.fpscr >>> 0)); return true;
    case 'mtfsf': { const fm = (i.w >>> 17) & 0xff; let k = 0; for (let f = 0; f < 8; f++) if (fm & (0x80 >> f)) k |= 0xf << (28 - 4 * f);
      m.fpscr = ((m.fpscr & ~k) | (Number(F.b0(B) & 0xffffffffn) & k)) >>> 0; return true; }
    case 'mtfsb0': m.fpscr = (m.fpscr & ~(0x80000000 >>> D)) >>> 0; return true;
    case 'mtfsb1': m.fpscr = (m.fpscr | (0x80000000 >>> D)) >>> 0; return true;
    case 'mtfsfi': { const s = 28 - 4 * i.crf; m.fpscr = ((m.fpscr & ~(0xf << s)) | (((i.w >>> 12) & 0xf) << s)) >>> 0; return true; }
    // paired singles
    case 'ps_add': F.s0(D, fr(a0() + b0())); F.s1(D, fr(a1() + b1())); return true;
    case 'ps_sub': F.s0(D, fr(a0() - b0())); F.s1(D, fr(a1() - b1())); return true;
    case 'ps_mul': F.s0(D, fr(a0() * c0())); F.s1(D, fr(a1() * c1())); return true;
    case 'ps_div': F.s0(D, fr(a0() / b0())); F.s1(D, fr(a1() / b1())); return true;
    case 'ps_madd': F.s0(D, fr(a0() * c0() + b0())); F.s1(D, fr(a1() * c1() + b1())); return true;
    case 'ps_msub': F.s0(D, fr(a0() * c0() - b0())); F.s1(D, fr(a1() * c1() - b1())); return true;
    case 'ps_nmadd': F.s0(D, fr(-(a0() * c0() + b0()))); F.s1(D, fr(-(a1() * c1() + b1()))); return true;
    case 'ps_nmsub': F.s0(D, fr(-(a0() * c0() - b0()))); F.s1(D, fr(-(a1() * c1() - b1()))); return true;
    case 'ps_sum0': { const x = fr(a0() + b1()), y = c1(); F.s0(D, x); F.s1(D, y); return true; }
    case 'ps_sum1': { const x = c0(), y = fr(a0() + b1()); F.s0(D, x); F.s1(D, y); return true; }
    case 'ps_muls0': { const k = c0(); F.s0(D, fr(a0() * k)); F.s1(D, fr(a1() * k)); return true; }
    case 'ps_muls1': { const k = c1(); F.s0(D, fr(a0() * k)); F.s1(D, fr(a1() * k)); return true; }
    case 'ps_madds0': { const k = c0(); F.s0(D, fr(a0() * k + b0())); F.s1(D, fr(a1() * k + b1())); return true; }
    case 'ps_madds1': { const k = c1(); F.s0(D, fr(a0() * k + b0())); F.s1(D, fr(a1() * k + b1())); return true; }
    case 'ps_sel': { const x = a0() >= 0 ? c0() : b0(), y = a1() >= 0 ? c1() : b1(); F.s0(D, x); F.s1(D, y); return true; }
    case 'ps_res': F.s0(D, fr(1 / b0())); F.s1(D, fr(1 / b1())); return true;
    case 'ps_rsqrte': F.s0(D, fr(1 / Math.sqrt(b0()))); F.s1(D, fr(1 / Math.sqrt(b1()))); return true;
    case 'ps_mr': F.sb0(D, F.b0(B)); F.sb1(D, F.b1(B)); return true;
    case 'ps_neg': F.sb0(D, F.b0(B) ^ SIGN); F.sb1(D, F.b1(B) ^ SIGN); return true;
    case 'ps_abs': F.sb0(D, F.b0(B) & ~SIGN); F.sb1(D, F.b1(B) & ~SIGN); return true;
    case 'ps_nabs': F.sb0(D, F.b0(B) | SIGN); F.sb1(D, F.b1(B) | SIGN); return true;
    case 'ps_merge00': case 'ps_merge01': case 'ps_merge10': case 'ps_merge11': {
      const x = op[8] === '0' ? F.b0(A) : F.b1(A), y = op[9] === '0' ? F.b0(B) : F.b1(B);
      F.sb0(D, x); F.sb1(D, y); return true; }
    case 'ps_cmpu0': case 'ps_cmpo0': m.setcr(i.crf, cmpNib(a0(), b0())); return true;
    case 'ps_cmpu1': case 'ps_cmpo1': m.setcr(i.crf, cmpNib(a1(), b1())); return true;
    case 'dcbz_l': return true; // locked-cache zero: no locked cache modelled
    case 'psq_l': case 'psq_lu': case 'psq_lx': case 'psq_lux': case 'psq_st': case 'psq_stu': case 'psq_stx': case 'psq_stux': {
      const idx = op.endsWith('x');
      const W = idx ? (i.w >>> 10) & 1 : (i.w >>> 15) & 1, I = idx ? (i.w >>> 7) & 7 : (i.w >>> 12) & 7;
      const a = idx ? eax : ((A0 + ((i.w << 20) >> 20)) >>> 0), g = gqr(I);
      if (op.startsWith('psq_l')) {
        const t = (g >>> 16) & 7, s = (g >>> 24) & 63;
        const x = dq(a, t, s), y = W ? 1.0 : dq(a + QSIZE(t), t, s);
        F.s0(D, x); F.s1(D, y);
      } else {
        const t = g & 7, s = (g >>> 8) & 63;
        q(a, t, s, F.p0(D), F.b0(D)); if (!W) q(a + QSIZE(t), t, s, F.p1(D), F.b1(D));
      }
      if (op.includes('u')) r[A] = a;
      return true;
    }
  }
  return false;
}
