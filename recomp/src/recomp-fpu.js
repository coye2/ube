// Recompiler: floating point + paired singles -> wasm. Semantics mirror src/fpu.js.
import { OP, T, VOID, sleb, uleb } from './wasm.js';
import { STATE, S, RAM_MASK } from './ppc.js';
import { c, get, set, tee, mem, bswap32, phys } from './recomp.js';

export const F0 = 41, F1 = 73; // ps0 / ps1 local bases
const FT0 = 105, FT1 = 106, I64B = 108, T0 = 37, T1 = 38, T2 = 39;
export const isFpr = (l) => l >= F0 && l < F1 + 32;
export const fpSlot = (l) => STATE + S.FPR + (l < F1 ? (l - F0) * 16 : (l - F1) * 16 + 8);
const p0 = (r) => F0 + r, p1 = (r) => F1 + r;

const W = {
  i64_load: 0x29, f32_load: 0x2a, f64_load: 0x2b, f32_store: 0x38, f64_store: 0x39,
  f64_eq: 0x61, f64_lt: 0x63, f64_gt: 0x64, f64_ge: 0x66,
  f64_abs: 0x99, f64_neg: 0x9a, f64_nearest: 0x9e, f64_sqrt: 0x9f,
  f64_add: 0xa0, f64_sub: 0xa1, f64_mul: 0xa2, f64_div: 0xa3, f64_min: 0xa4, f64_max: 0xa5,
  f64_convert_i32_s: 0xb7, f32_demote: 0xb6, f64_promote: 0xbb,
  i32_reinterp: 0xbc, i64_reinterp: 0xbd, f32_reinterp: 0xbe, f64_reinterp: 0xbf,
  i64_and: 0x83, i64_or: 0x84, i64_xor: 0x85, i64_shl: 0x86, i64_shr_u: 0x88, i64_const: 0x42,
  i64_extend_u: 0xad, i64_extend_s: 0xac, i32_wrap: 0xa7, f64_const: 0x44,
};
const TRUNC_SAT_S = [0xfc, 0x02];
function sleb64(b) {
  b = BigInt.asIntN(64, BigInt(b)); const out = [];
  while (true) { const x = Number(b & 0x7fn); b >>= 7n;
    if ((b === 0n && !(x & 0x40)) || (b === -1n && (x & 0x40))) { out.push(x); return out; } out.push(x | 0x80); }
}
const k64 = (v) => [W.i64_const, ...sleb64(v)];
const fc = (x) => { const b = new Uint8Array(new Float64Array([x]).buffer); return [W.f64_const, ...b]; };
const single = () => [W.f32_demote, W.f64_promote];
const QNAN_HI = 0xfff8000000000000n;

// --- wasm helper functions for quantized loads/stores (one copy per module) ---
const L = (n) => [OP.local_get, n], LS = (n) => [OP.local_set, n], LT = (n) => [OP.local_tee, n];
const ci = (v) => [OP.i32_const, ...sleb(v | 0)];
const physL = () => [...ci(RAM_MASK), OP.i32_and];
const bsw32L = (t) => [...LT(t), ...ci(0xff00ff00), OP.i32_and, ...ci(8), OP.i32_rotl, ...L(t), ...ci(0x00ff00ff), OP.i32_and, ...ci(8), OP.i32_rotr, OP.i32_or];
const bsw16L = (t) => [...LT(t), ...ci(0xff), OP.i32_and, ...ci(8), OP.i32_shl, ...L(t), ...ci(8), OP.i32_shr_u, ...ci(0xff), OP.i32_and, OP.i32_or];
// 2^(sign-extended 6-bit s) with sign `dir` (+1 store, -1 load); s in local `sl`
const pow2 = (sl, dir) => [...ci(1023), ...L(sl), ...ci(26), OP.i32_shl, ...ci(26), OP.i32_shr_s, dir < 0 ? OP.i32_sub : OP.i32_add,
  W.i64_extend_s, ...k64(52), W.i64_shl, W.f64_reinterp];

export function buildQuantHelpers(mb) {
  const dq = mb.declare([T.i32, T.i32, T.i32], [T.f64]); // (ea, type, scale) -> f64
  const ld = (kind) => kind === 8 ? [...L(0), ...physL(), OP.i32_load8_u, 0, 0] : [...L(0), ...physL(), OP.i32_load16_u, 0, 0, ...bsw16L(3)];
  mb.define(dq, [T.i32], [
    ...L(1), ...ci(4), OP.i32_lt_u, OP.if, T.f64,
      ...L(0), ...physL(), OP.i32_load, 0, 0, ...bsw32L(3), W.f32_reinterp, W.f64_promote,
    OP.else,
      ...L(1), ...ci(4), OP.i32_eq, OP.if, T.i32, ...ld(8),
      OP.else, ...L(1), ...ci(5), OP.i32_eq, OP.if, T.i32, ...ld(16),
      OP.else, ...L(1), ...ci(6), OP.i32_eq, OP.if, T.i32, ...ld(8), OP.i32_extend8_s,
      OP.else, ...ld(16), OP.i32_extend16_s, OP.end, OP.end, OP.end,
      W.f64_convert_i32_s, ...pow2(2, -1), W.f64_mul,
    OP.end,
  ]);
  const q = mb.declare([T.i32, T.i32, T.i32, T.f64], []); // (ea, type, scale, value)
  const sel = (a, b, cond) => [...a, ...b, ...cond, OP.select];
  const is = (n) => [...L(1), ...ci(n), OP.i32_eq];
  mb.define(q, [T.f64, T.i32], [
    ...L(1), ...ci(4), OP.i32_lt_u, OP.if, VOID,
      ...L(0), ...physL(), ...L(3), W.f32_demote, W.i32_reinterp, ...bsw32L(5), OP.i32_store, 0, 0,
    OP.else,
      ...sel(fc(255), sel(fc(65535), sel(fc(127), fc(32767), is(6)), is(5)), is(4)),
      ...sel(fc(0), sel(fc(0), sel(fc(-128), fc(-32768), is(6)), is(5)), is(4)),
      ...L(3), ...pow2(2, +1), W.f64_mul, W.f64_max, W.f64_min, ...TRUNC_SAT_S, ...LS(5),
      ...L(1), ...ci(1), OP.i32_and, OP.if, VOID,
        ...L(0), ...physL(), ...L(5), ...bsw16L(5), OP.i32_store16, 0, 0,
      OP.else, ...L(0), ...physL(), ...L(5), OP.i32_store8, 0, 0, OP.end,
    OP.end,
  ]);
  return { dq, q };
}

// --- per-instruction emission ---
const ldF32 = (addr) => [...addr, ...phys(), ...mem(OP.i32_load), ...bswap32(), W.f32_reinterp, W.f64_promote];
const ldF64 = (addr) => [...addr, ...tee(T1), ...phys(), ...mem(OP.i32_load), ...bswap32(), W.i64_extend_u, ...k64(32), W.i64_shl,
  ...get(T1), ...c(4), OP.i32_add, ...phys(), ...mem(OP.i32_load), ...bswap32(), W.i64_extend_u, W.i64_or, W.f64_reinterp];
const stF32 = (addr, val) => [...addr, ...phys(), ...val, W.f32_demote, W.i32_reinterp, ...bswap32(), ...mem(OP.i32_store)];
const stF64 = (addr, val) => [...val, W.i64_reinterp, ...set(I64B), ...addr, ...set(T1),
  ...get(T1), ...phys(), ...get(I64B), ...k64(32), W.i64_shr_u, W.i32_wrap, ...bswap32(), ...mem(OP.i32_store),
  ...get(T1), ...c(4), OP.i32_add, ...phys(), ...get(I64B), W.i32_wrap, ...bswap32(), ...mem(OP.i32_store)];

export function emitFpu(rc, i) {
  const op = i.op, D = i.d, A = i.a, B = i.b, C = (i.w >>> 6) & 31;
  const rA0 = A ? get(A) : c(0);
  const ea = [...rA0, ...c(i.simm), OP.i32_add], eax = [...rA0, ...get(B), OP.i32_add];
  const a0 = get(p0(A)), a1 = get(p1(A)), b0 = get(p0(B)), b1 = get(p1(B)), c0 = get(p0(C)), c1 = get(p1(C));
  const bin = (x, y, o) => [...x, ...y, o];
  const add = (x, y) => bin(x, y, W.f64_add), sub = (x, y) => bin(x, y, W.f64_sub), mul = (x, y) => bin(x, y, W.f64_mul), div = (x, y) => bin(x, y, W.f64_div);
  const neg = (x) => [...x, W.f64_neg];
  const S0 = (e) => [...e, ...set(p0(D))];
  const fill = (e) => [...e, ...single(), ...tee(FT0), ...set(p0(D)), ...get(FT0), ...set(p1(D))];
  const pair = (e0, e1, rnd = true) => [...e0, ...(rnd ? single() : []), ...set(FT0), ...e1, ...(rnd ? single() : []), ...set(FT1),
    ...get(FT0), ...set(p0(D)), ...get(FT1), ...set(p1(D))];
  const fsel = (a, cc, b) => [...cc, ...b, ...a, ...fc(0), W.f64_ge, OP.select];
  const cmpNib = (x, y) => [...c(8), ...c(4), ...c(2), ...c(1), ...x, ...y, W.f64_eq, OP.select, ...x, ...y, W.f64_gt, OP.select, ...x, ...y, W.f64_lt, OP.select];
  const bits = (e) => [...e, W.i64_reinterp], fromBits = (e) => [...e, W.f64_reinterp];
  const SIGN = 0x8000000000000000n;
  const upd = (addr, body, isUpd) => isUpd ? [...addr, ...set(T0), ...body(get(T0)), ...get(T0), ...set(A)] : body(addr);
  const fpscr = () => [...c(STATE + S.FPSCR), ...mem(OP.i32_load)];
  const setFpscr = (e) => [...c(STATE + S.FPSCR), ...e, ...mem(OP.i32_store)];

  switch (op) {
    case 'lfs': case 'lfsu': case 'lfsx': case 'lfsux':
      return upd(op.endsWith('x') ? eax : ea, (a) => [...ldF32(a), ...tee(FT0), ...set(p0(D)), ...get(FT0), ...set(p1(D))], op.includes('u'));
    case 'lfd': case 'lfdu': case 'lfdx': case 'lfdux':
      return upd(op.endsWith('x') ? eax : ea, (a) => [...ldF64(a), ...set(p0(D))], op.includes('u'));
    case 'stfs': case 'stfsu': case 'stfsx': case 'stfsux':
      return upd(op.endsWith('x') ? eax : ea, (a) => stF32(a, get(p0(D))), op.includes('u'));
    case 'stfd': case 'stfdu': case 'stfdx': case 'stfdux':
      return upd(op.endsWith('x') ? eax : ea, (a) => stF64(a, get(p0(D))), op.includes('u'));
    case 'stfiwx': return [...eax, ...phys(), ...bits(get(p0(D))), W.i32_wrap, ...bswap32(), ...mem(OP.i32_store)];
    case 'fadd': return S0(add(a0, b0));
    case 'fsub': return S0(sub(a0, b0));
    case 'fmul': return S0(mul(a0, c0));
    case 'fdiv': return S0(div(a0, b0));
    case 'fmadd': return S0(add(mul(a0, c0), b0));
    case 'fmsub': return S0(sub(mul(a0, c0), b0));
    case 'fnmadd': return S0(neg(add(mul(a0, c0), b0)));
    case 'fnmsub': return S0(neg(sub(mul(a0, c0), b0)));
    case 'fsel': return S0(fsel(a0, c0, b0));
    case 'frsqrte': return S0(div(fc(1), [...b0, W.f64_sqrt]));
    case 'fadds': return fill(add(a0, b0));
    case 'fsubs': return fill(sub(a0, b0));
    case 'fmuls': return fill(mul(a0, c0));
    case 'fdivs': return fill(div(a0, b0));
    case 'fmadds': return fill(add(mul(a0, c0), b0));
    case 'fmsubs': return fill(sub(mul(a0, c0), b0));
    case 'fnmadds': return fill(neg(add(mul(a0, c0), b0)));
    case 'fnmsubs': return fill(neg(sub(mul(a0, c0), b0)));
    case 'fres': return fill(div(fc(1), b0));
    case 'frsp': return fill(b0);
    case 'fmr': return S0(b0);
    case 'fneg': return S0([...b0, W.f64_neg]);
    case 'fabs': return S0([...b0, W.f64_abs]);
    case 'fnabs': return S0([...b0, W.f64_abs, W.f64_neg]);
    case 'fctiw': case 'fctiwz': {
      const conv = op === 'fctiwz' ? [...get(FT0)] : [...get(FT0), W.f64_nearest];
      return [...b0, ...set(FT0), ...conv, ...TRUNC_SAT_S, ...c(0x80000000), ...get(FT0), ...get(FT0), W.f64_eq, OP.select,
        W.i64_extend_u, ...k64(QNAN_HI), W.i64_or, W.f64_reinterp, ...set(p0(D))];
    }
    case 'fcmpu': case 'fcmpo': return rc.setCr(i.crf, cmpNib(a0, b0));
    case 'mffs': return S0(fromBits([...fpscr(), W.i64_extend_u, ...k64(QNAN_HI), W.i64_or]));
    case 'mtfsf': { const fm = (i.w >>> 17) & 0xff; let k = 0; for (let f = 0; f < 8; f++) if (fm & (0x80 >> f)) k |= 0xf << (28 - 4 * f);
      return setFpscr([...fpscr(), ...c(~k), OP.i32_and, ...bits(b0), W.i32_wrap, ...c(k), OP.i32_and, OP.i32_or]); }
    case 'mtfsb0': return setFpscr([...fpscr(), ...c(~(0x80000000 >>> D)), OP.i32_and]);
    case 'mtfsb1': return setFpscr([...fpscr(), ...c(0x80000000 >>> D), OP.i32_or]);
    case 'mtfsfi': { const sh = 28 - 4 * i.crf; return setFpscr([...fpscr(), ...c(~(0xf << sh)), OP.i32_and, ...c(((i.w >>> 12) & 0xf) << sh), OP.i32_or]); }
    case 'ps_add': return pair(add(a0, b0), add(a1, b1));
    case 'ps_sub': return pair(sub(a0, b0), sub(a1, b1));
    case 'ps_mul': return pair(mul(a0, c0), mul(a1, c1));
    case 'ps_div': return pair(div(a0, b0), div(a1, b1));
    case 'ps_madd': return pair(add(mul(a0, c0), b0), add(mul(a1, c1), b1));
    case 'ps_msub': return pair(sub(mul(a0, c0), b0), sub(mul(a1, c1), b1));
    case 'ps_nmadd': return pair(neg(add(mul(a0, c0), b0)), neg(add(mul(a1, c1), b1)));
    case 'ps_nmsub': return pair(neg(sub(mul(a0, c0), b0)), neg(sub(mul(a1, c1), b1)));
    case 'ps_sum0': return [...add(a0, b1), ...single(), ...set(FT0), ...c1, ...set(FT1), ...get(FT0), ...set(p0(D)), ...get(FT1), ...set(p1(D))];
    case 'ps_sum1': return [...c0, ...set(FT0), ...add(a0, b1), ...single(), ...set(FT1), ...get(FT0), ...set(p0(D)), ...get(FT1), ...set(p1(D))];
    case 'ps_muls0': return pair(mul(a0, c0), mul(a1, c0));
    case 'ps_muls1': return pair(mul(a0, c1), mul(a1, c1));
    case 'ps_madds0': return pair(add(mul(a0, c0), b0), add(mul(a1, c0), b1));
    case 'ps_madds1': return pair(add(mul(a0, c1), b0), add(mul(a1, c1), b1));
    case 'ps_sel': return pair(fsel(a0, c0, b0), fsel(a1, c1, b1), false);
    case 'ps_res': return pair(div(fc(1), b0), div(fc(1), b1));
    case 'ps_rsqrte': return pair(div(fc(1), [...b0, W.f64_sqrt]), div(fc(1), [...b1, W.f64_sqrt]));
    case 'ps_mr': return pair(b0, b1, false);
    case 'ps_neg': return pair([...b0, W.f64_neg], [...b1, W.f64_neg], false);
    case 'ps_abs': return pair([...b0, W.f64_abs], [...b1, W.f64_abs], false);
    case 'ps_nabs': return pair([...b0, W.f64_abs, W.f64_neg], [...b1, W.f64_abs, W.f64_neg], false);
    case 'ps_merge00': return pair(a0, b0, false);
    case 'ps_merge01': return pair(a0, b1, false);
    case 'ps_merge10': return pair(a1, b0, false);
    case 'ps_merge11': return pair(a1, b1, false);
    case 'ps_cmpu0': case 'ps_cmpo0': return rc.setCr(i.crf, cmpNib(a0, b0));
    case 'ps_cmpu1': case 'ps_cmpo1': return rc.setCr(i.crf, cmpNib(a1, b1));
    case 'dcbz_l': return [];
    case 'psq_l': case 'psq_lu': case 'psq_lx': case 'psq_lux': case 'psq_st': case 'psq_stu': case 'psq_stx': case 'psq_stux': {
      const idx = op.endsWith('x');
      const Wb = idx ? (i.w >>> 10) & 1 : (i.w >>> 15) & 1, I = idx ? (i.w >>> 7) & 7 : (i.w >>> 12) & 7;
      const addr = idx ? eax : [...rA0, ...c((i.w << 20) >> 20), OP.i32_add];
      const isLoad = op.startsWith('psq_l');
      const o = [...addr, ...set(T1), ...c(STATE + S.SPR + (912 + I) * 4), ...mem(OP.i32_load), ...set(T2)];
      if (isLoad) o.push(...get(T2), ...c(16), OP.i32_shr_u, ...c(7), OP.i32_and, ...set(T0), ...get(T2), ...c(24), OP.i32_shr_u, ...c(63), OP.i32_and, ...set(T2));
      else o.push(...get(T2), ...c(7), OP.i32_and, ...set(T0), ...get(T2), ...c(8), OP.i32_shr_u, ...c(63), OP.i32_and, ...set(T2));
      const size = [...c(2), ...c(1), ...get(T0), ...c(1), OP.i32_and, OP.select, ...c(4), ...get(T0), ...c(4), OP.i32_and, OP.select];
      const second = [...get(T1), ...size, OP.i32_add];
      if (isLoad) {
        o.push(...get(T1), ...get(T0), ...get(T2), OP.call, ...uleb(rc.imp.dq), ...set(FT0));
        if (Wb) o.push(...fc(1), ...set(FT1)); else o.push(...second, ...get(T0), ...get(T2), OP.call, ...uleb(rc.imp.dq), ...set(FT1));
        o.push(...get(FT0), ...set(p0(D)), ...get(FT1), ...set(p1(D)));
      } else {
        o.push(...get(T1), ...get(T0), ...get(T2), ...get(p0(D)), OP.call, ...uleb(rc.imp.q));
        if (!Wb) o.push(...second, ...get(T0), ...get(T2), ...get(p1(D)), OP.call, ...uleb(rc.imp.q));
      }
      if (op.includes('u')) o.push(...get(T1), ...set(A));
      return o;
    }
  }
  return null;
}
