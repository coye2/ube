// Static recompiler: Gekko PowerPC machine code -> one WebAssembly module.
// Guest registers live in wasm locals inside a function and are flushed to the
// shared STATE block around calls, so separately compiled modules interoperate.
import { ModuleBuilder, OP, T, VOID, sleb, uleb } from './wasm.js';
import { decode, mask, isBranch, NOPS, RAM_MASK, STATE, S, MEM_PAGES } from './ppc.js';
import { emitFpu, F0, F1, isFpr, fpSlot, buildQuantHelpers } from './recomp-fpu.js';

// local indices
export const LR = 32, CTR = 33, CR = 34, XER = 35, BLK = 36, T0 = 37, T1 = 38, T2 = 39, T64 = 40;
// 0-39 i32, 40 i64, 41-104 f64 (ps0 f0-31, ps1 f0-31), 105-107 f64 temps, 108 i64 temp
const LOCALS = [...Array(40).fill(T.i32), T.i64, ...Array(67).fill(T.f64), T.i64];
const CA_BIT = 0x20000000;
const I64_ADD = 0x7c;

export const c = (v) => [OP.i32_const, ...sleb(v | 0)];
// Register-usage tracking: which guest registers (locals 0..35) a function touches.
let USE = new Set(), DEF = new Set();
const isReg = (l) => l < 36 || isFpr(l);
export const get = (l) => { if (isReg(l)) USE.add(l); return [OP.local_get, ...uleb(l)]; };
export const set = (l) => { if (isReg(l)) DEF.add(l); return [OP.local_set, ...uleb(l)]; };
export const tee = (l) => { if (isReg(l)) DEF.add(l); return [OP.local_tee, ...uleb(l)]; };
const FLUSH = { m: 'flush' }, RELOAD = { m: 'reload' };
export const mem = (op, off = 0) => [op, 0, ...uleb(off)]; // align=0 (unaligned safe)

// big-endian helpers (expression on stack -> swapped value on stack)
export const bswap32 = () => [...tee(T2), ...c(0xff00ff00), OP.i32_and, ...c(8), OP.i32_rotl,
  ...get(T2), ...c(0x00ff00ff), OP.i32_and, ...c(8), OP.i32_rotr, OP.i32_or];
export const bswap16 = () => [...tee(T2), ...c(0xff), OP.i32_and, ...c(8), OP.i32_shl,
  ...get(T2), ...c(8), OP.i32_shr_u, ...c(0xff), OP.i32_and, OP.i32_or];
export const phys = () => [...c(RAM_MASK), OP.i32_and];

const slot = (r) => isFpr(r) ? fpSlot(r) : STATE + (r < 32 ? r * 4 : [S.LR, S.CTR, S.CR, S.XER][r - 32]);
// Markers, expanded per function once register usage is known.
const flush = () => [FLUSH];
const reload = () => [RELOAD];
function expand(body, used, written) {
  const fl = [], rl = [];
  for (const r of written) fl.push(OP.i32_const, ...sleb(slot(r)), OP.local_get, ...uleb(r), isFpr(r) ? 0x39 : OP.i32_store, 0, 0);
  for (const r of used) rl.push(OP.i32_const, ...sleb(slot(r)), isFpr(r) ? 0x2b : OP.i32_load, 0, 0, OP.local_set, ...uleb(r));
  const out = [];
  for (const x of body) {
    if (x === FLUSH) for (const b of fl) out.push(b);
    else if (x === RELOAD) for (const b of rl) out.push(b);
    else out.push(x);
  }
  return out;
}

export class Recompiler {
  constructor(readWord /* (addr)=>u32 */, inText /* (addr)=>bool */) {
    this.read = readWord; this.inText = inText;
    this.entries = new Set(); this.stats = { functions: 0, instructions: 0, unimplemented: new Map() };
  }

  // Seed function entries by scanning text for `bl` targets.
  scanCalls(ranges) {
    for (const [lo, hi] of ranges) for (let pc = lo; pc < hi; pc += 4) {
      const w = this.read(pc);
      if ((w >>> 26) === 18 && (w & 1)) { const t = decode(w, pc).target; if (this.inText(t)) this.entries.add(t); }
    }
  }

  // Collect the instructions belonging to the function at `entry`.
  discover(entry) {
    const seen = new Map(), leaders = new Set([entry]), work = [entry];
    while (work.length) {
      let pc = work.pop();
      while (!seen.has(pc) && this.inText(pc)) {
        if (pc !== entry && this.entries.has(pc)) break; // fell into another function: tail call later
        const i = decode(this.read(pc), pc);
        seen.set(pc, i);
        if (i.op === 'b' && !i.lk) {
          if (!this.entries.has(i.target) && this.inText(i.target)) { leaders.add(i.target); work.push(i.target); }
          leaders.add(pc + 4); break;
        }
        if (i.op === 'bc' && !i.lk) {
          if (!this.entries.has(i.target) && this.inText(i.target)) { leaders.add(i.target); work.push(i.target); }
          leaders.add(pc + 4); pc += 4; continue;
        }
        if ((i.op === 'bclr' || i.op === 'bcctr') && !i.lk) {
          leaders.add(pc + 4);
          if ((i.d & 0x14) === 0x14) break; // unconditional
          pc += 4; continue;
        }
        if (i.op === null || i.op === 'rfi') break;
        pc += 4;
      }
    }
    // build blocks
    const addrs = [...seen.keys()].sort((x, y) => x - y);
    const blocks = [];
    let cur = null;
    for (const a of addrs) {
      if (!cur || leaders.has(a) || a !== cur.end) { cur = { start: a, end: a, insns: [] }; blocks.push(cur); }
      cur.insns.push(seen.get(a)); cur.end = a + 4;
    }
    return blocks;
  }

  compileModule(entryList, fnName = (a) => 'f_' + a.toString(16).padStart(8, '0')) {
    const mb = new ModuleBuilder();
    mb.importMemory('env', 'mem', MEM_PAGES);
    this.imp = {
      icall: mb.importFunc('env', 'icall', [T.i32], []),
      unimpl: mb.importFunc('env', 'unimpl', [T.i32, T.i32], []),
      mftb: mb.importFunc('env', 'mftb', [T.i32], [T.i32]),
      sc: mb.importFunc('env', 'sc', [], []),
    };
    Object.assign(this.imp, buildQuantHelpers(mb));
    this.index = new Map();
    for (const e of entryList) this.index.set(e, mb.declare([], []));
    for (const e of entryList) {
      const body = this.compileFunction(e);
      mb.define(this.index.get(e), LOCALS, body);
      mb.exportFunc(fnName(e), this.index.get(e));
      this.stats.functions++;
    }
    return mb.build();
  }

  compileFunction(entry) {
    USE = new Set(); DEF = new Set();
    const body = this.emitFunction(entry);
    const used = [...new Set([...USE, ...DEF])].sort((a, b) => a - b), written = [...DEF].sort((a, b) => a - b);
    return expand(body, used, written);
  }

  emitFunction(entry) {
    const blocks = this.discover(entry);
    if (!blocks.length) { // no decodable code at this address (outside text, or data): stub that reports it
      (this.stats.emptyEntries ??= []).push(entry >>> 0);
      return [...c(entry), ...c(0), OP.call, ...uleb(this.imp.unimpl), OP.unreachable];
    }
    const bidx = new Map(blocks.map((b, k) => [b.start, k]));
    const N = blocks.length;
    const o = [...reload(), ...c(bidx.get(entry)), ...set(BLK), OP.loop, VOID];
    for (let k = 0; k < N; k++) o.push(OP.block, VOID);
    o.push(...get(BLK), OP.br_table, ...uleb(N), ...Array.from({ length: N }, (_, k) => uleb(k)).flat(), ...uleb(N - 1));
    blocks.forEach((blk, k) => {
      o.push(OP.end); // close block k -> its code follows
      const ctx = { loopDepth: N - 1 - k, bidx };
      for (const i of blk.insns) { this.stats.instructions++; o.push(...this.insn(i, ctx)); }
      // fallthrough past block end
      const last = blk.insns[blk.insns.length - 1];
      const nextPc = blk.end;
      if (!(last.op === 'b' && !last.lk) && !((last.op === 'bclr' || last.op === 'bcctr') && !last.lk && (last.d & 0x14) === 0x14)) {
        if (k + 1 < N && blocks[k + 1].start === nextPc) { /* falls into next block's code */ }
        else o.push(...this.jump(nextPc, ctx));
      }
    });
    o.push(OP.end); // loop
    return o;
  }

  // Transfer control to guest address `tgt` (inside function: dispatch; else tail call).
  jump(tgt, ctx) {
    if (ctx.bidx.has(tgt)) return [...c(ctx.bidx.get(tgt)), ...set(BLK), OP.br, ...uleb(ctx.loopDepth)];
    return this.tailcall(tgt);
  }
  tailcall(tgt) {
    if (this.index.has(tgt)) return [...flush(), OP.call, ...uleb(this.index.get(tgt)), OP.return];
    if (!this.inText(tgt)) return [...flush(), ...c(tgt), ...c(0), OP.call, ...uleb(this.imp.unimpl), OP.unreachable];
    return [...flush(), ...c(tgt), OP.call, ...uleb(this.imp.icall), OP.return];
  }
  call(tgt) {
    if (this.index.has(tgt)) return [...flush(), OP.call, ...uleb(this.index.get(tgt)), ...reload()];
    return [...flush(), ...c(tgt), OP.call, ...uleb(this.imp.icall), ...reload()];
  }

  setCr(f, nibbleCode) { // nibbleCode leaves a 4-bit value on the stack
    const s = 28 - 4 * f;
    return [...get(CR), ...c(~(0xf << s)), OP.i32_and, ...nibbleCode, ...c(s), OP.i32_shl, OP.i32_or, ...set(CR)];
  }
  cmpNib(x, y, uns) {
    const lt = uns ? OP.i32_lt_u : OP.i32_lt_s, gt = uns ? OP.i32_gt_u : OP.i32_gt_s;
    return [...c(8), ...c(4), ...c(2), ...x, ...y, gt, OP.select, ...x, ...y, lt, OP.select,
      ...get(XER), ...c(31), OP.i32_shr_u, OP.i32_or];
  }
  record(reg) { return this.setCr(0, this.cmpNib(get(reg), c(0), false)); }
  setCa(bitCode) { return [...get(XER), ...c(~CA_BIT), OP.i32_and, ...bitCode, ...c(29), OP.i32_shl, OP.i32_or, ...set(XER)]; }
  getCa() { return [...get(XER), ...c(29), OP.i32_shr_u, ...c(1), OP.i32_and]; }
  // dst = x + y + cin with carry-out into XER[CA]
  add3(dst, x, y, cin) {
    const u64 = (e) => [...e, OP.i64_extend_i32_u];
    return [...u64(x), ...u64(y), I64_ADD, ...u64(cin), I64_ADD, ...tee(T64),
      OP.i32_wrap_i64, ...set(dst), ...this.setCa([...get(T64), OP.i64_const, 32, OP.i64_shr_u, OP.i32_wrap_i64])];
  }

  cond(i) { // leaves branch-taken condition (i32) on stack; handles CTR decrement for bc/bclr
    const BO = i.d, o = [];
    const parts = [];
    if (i.op !== 'bcctr' && !(BO & 4)) {
      o.push(...get(CTR), ...c(1), OP.i32_sub, ...set(CTR));
      parts.push([...get(CTR), ...(BO & 2 ? [OP.i32_eqz] : [...c(0), OP.i32_ne])]);
    }
    if (!(BO & 16)) {
      const bit = [...get(CR), ...c(31 - i.a), OP.i32_shr_u, ...c(1), OP.i32_and];
      parts.push(BO & 8 ? bit : [...bit, OP.i32_eqz]);
    }
    if (!parts.length) o.push(...c(1));
    else { o.push(...parts[0]); if (parts[1]) o.push(...parts[1], OP.i32_and); }
    return o;
  }

  insn(i, ctx) {
    const R = (n) => get(n), rA0 = i.a ? R(i.a) : c(0);
    const ea = [...rA0, ...c(i.simm), OP.i32_add];
    const eax = [...rA0, ...R(i.b), OP.i32_add];
    const ld = (addr, kind, d, upd) => {
      const o = [...addr, ...tee(T0), ...phys()];
      if (kind === 32) o.push(...mem(OP.i32_load), ...bswap32());
      else if (kind === 8) o.push(...mem(OP.i32_load8_u));
      else { o.push(...mem(OP.i32_load16_u), ...bswap16()); if (kind === -16) o.push(OP.i32_extend16_s); }
      o.push(...set(d)); if (upd) o.push(...get(T0), ...set(i.a));
      return o;
    };
    const st = (addr, kind, upd) => {
      const o = [...addr, ...tee(T0), ...phys(), ...R(i.d)];
      if (kind === 32) o.push(...bswap32(), ...mem(OP.i32_store));
      else if (kind === 8) o.push(...mem(OP.i32_store8));
      else o.push(...bswap16(), ...mem(OP.i32_store16));
      if (upd) o.push(...get(T0), ...set(i.a));
      return o;
    };
    const bin = (dst, x, y, op, rc = i.rc) => [...x, ...y, op, ...set(dst), ...(rc ? this.record(dst) : [])];
    const un = (dst, code, rc = i.rc) => [...code, ...set(dst), ...(rc ? this.record(dst) : [])];
    const not = (e) => [...e, ...c(-1), OP.i32_xor];
    const rot = (x, sh) => [...x, ...sh, OP.i32_rotl];
    const D = i.d, A = i.a, B = i.b;
    const rc = (dst) => (i.rc ? this.record(dst) : []);

    switch (i.op) {
      case 'addi': return un(D, [...rA0, ...c(i.simm), OP.i32_add], 0);
      case 'addis': return un(D, [...rA0, ...c(i.simm << 16), OP.i32_add], 0);
      case 'addic': return this.add3(D, R(A), c(i.simm), c(0));
      case 'addic.': return [...this.add3(D, R(A), c(i.simm), c(0)), ...this.record(D)];
      case 'subfic': return this.add3(D, not(R(A)), c(i.simm), c(1));
      case 'mulli': return un(D, [...R(A), ...c(i.simm), OP.i32_mul], 0);
      case 'add': return bin(D, R(A), R(B), OP.i32_add);
      case 'subf': return bin(D, R(B), R(A), OP.i32_sub);
      case 'neg': return un(D, [...c(0), ...R(A), OP.i32_sub]);
      case 'mullw': return bin(D, R(A), R(B), OP.i32_mul);
      case 'addc': return [...this.add3(D, R(A), R(B), c(0)), ...rc(D)];
      case 'adde': return [...this.add3(D, R(A), R(B), this.getCa()), ...rc(D)];
      case 'addze': return [...this.add3(D, R(A), c(0), this.getCa()), ...rc(D)];
      case 'addme': return [...this.add3(D, R(A), c(-1), this.getCa()), ...rc(D)];
      case 'subfc': return [...this.add3(D, not(R(A)), R(B), c(1)), ...rc(D)];
      case 'subfe': return [...this.add3(D, not(R(A)), R(B), this.getCa()), ...rc(D)];
      case 'subfze': return [...this.add3(D, not(R(A)), c(0), this.getCa()), ...rc(D)];
      case 'subfme': return [...this.add3(D, not(R(A)), c(-1), this.getCa()), ...rc(D)];
      case 'mulhw': case 'mulhwu': {
        const ext = i.op === 'mulhw' ? OP.i64_extend_i32_s : OP.i64_extend_i32_u;
        return un(D, [...R(A), ext, ...R(B), ext, OP.i64_mul, OP.i64_const, 32, OP.i64_shr_u, OP.i32_wrap_i64]);
      }
      case 'divw': // overflow/zero -> (a<0 ? -1 : 0), matching Gekko/Dolphin
        return un(D, [...R(B), OP.i32_eqz, ...R(A), ...c(0x80000000), OP.i32_eq, ...R(B), ...c(-1), OP.i32_eq, OP.i32_and, OP.i32_or,
          OP.if, T.i32, ...R(A), ...c(31), OP.i32_shr_s, OP.else, ...R(A), ...R(B), OP.i32_div_s, OP.end]);
      case 'divwu':
        return un(D, [...R(B), OP.i32_eqz, OP.if, T.i32, ...c(0), OP.else, ...R(A), ...R(B), OP.i32_div_u, OP.end]);
      // logical (rS = i.d, rA = dst)
      case 'ori': return un(A, [...R(D), ...c(i.uimm), OP.i32_or], 0);
      case 'oris': return un(A, [...R(D), ...c(i.uimm << 16), OP.i32_or], 0);
      case 'xori': return un(A, [...R(D), ...c(i.uimm), OP.i32_xor], 0);
      case 'xoris': return un(A, [...R(D), ...c(i.uimm << 16), OP.i32_xor], 0);
      case 'andi.': return un(A, [...R(D), ...c(i.uimm), OP.i32_and], 1);
      case 'andis.': return un(A, [...R(D), ...c(i.uimm << 16), OP.i32_and], 1);
      case 'and': return bin(A, R(D), R(B), OP.i32_and);
      case 'or': return bin(A, R(D), R(B), OP.i32_or);
      case 'xor': return bin(A, R(D), R(B), OP.i32_xor);
      case 'andc': return bin(A, R(D), not(R(B)), OP.i32_and);
      case 'orc': return bin(A, R(D), not(R(B)), OP.i32_or);
      case 'nor': return un(A, not([...R(D), ...R(B), OP.i32_or]));
      case 'nand': return un(A, not([...R(D), ...R(B), OP.i32_and]));
      case 'eqv': return un(A, not([...R(D), ...R(B), OP.i32_xor]));
      case 'extsb': return un(A, [...R(D), OP.i32_extend8_s]);
      case 'extsh': return un(A, [...R(D), OP.i32_extend16_s]);
      case 'cntlzw': return un(A, [...R(D), OP.i32_clz]);
      case 'slw': case 'srw': // shift amounts 32..63 give 0
        return un(A, [...R(D), ...R(B), i.op === 'slw' ? OP.i32_shl : OP.i32_shr_u, ...c(0),
          ...R(B), ...c(32), OP.i32_and, OP.i32_eqz, OP.select]);
      case 'srawi': {
        const n = B;
        if (n === 0) return [...un(A, R(D)), ...this.setCa(c(0))];
        return [...R(D), ...set(T1),
          ...this.setCa([...get(T1), ...c(0), OP.i32_lt_s, ...get(T1), ...c((1 << n) - 1), OP.i32_and, ...c(0), OP.i32_ne, OP.i32_and]),
          ...un(A, [...get(T1), ...c(n), OP.i32_shr_s])];
      }
      case 'sraw': // n = rB & 63; n>31 -> sign fill
        return [...R(D), ...set(T1), ...R(B), ...c(63), OP.i32_and, ...set(T0),
          ...get(T0), ...c(31), OP.i32_gt_u,
          OP.if, VOID,
            ...this.setCa([...get(T1), ...c(0), OP.i32_lt_s]),
            ...get(T1), ...c(31), OP.i32_shr_s, ...set(A),
          OP.else,
            ...this.setCa([...get(T1), ...c(0), OP.i32_lt_s,
              ...get(T1), ...c(1), ...get(T0), OP.i32_shl, ...c(1), OP.i32_sub, OP.i32_and, ...c(0), OP.i32_ne, OP.i32_and]),
            ...get(T1), ...get(T0), OP.i32_shr_s, ...set(A),
          OP.end, ...rc(A)];
      case 'rlwinm': return un(A, [...rot(R(D), c(B)), ...c(mask(i.mb, i.me)), OP.i32_and]);
      case 'rlwnm': return un(A, [...rot(R(D), R(B)), ...c(mask(i.mb, i.me)), OP.i32_and]);
      case 'rlwimi': { const m = mask(i.mb, i.me);
        return un(A, [...rot(R(D), c(B)), ...c(m), OP.i32_and, ...R(A), ...c(~m), OP.i32_and, OP.i32_or]); }
      case 'cmpi': return this.setCr(i.crf, this.cmpNib(R(A), c(i.simm), false));
      case 'cmpli': return this.setCr(i.crf, this.cmpNib(R(A), c(i.uimm), true));
      case 'cmp': return this.setCr(i.crf, this.cmpNib(R(A), R(B), false));
      case 'cmpl': return this.setCr(i.crf, this.cmpNib(R(A), R(B), true));
      // memory
      case 'lwz': return ld(ea, 32, D); case 'lwzu': return ld(ea, 32, D, 1);
      case 'lwzx': return ld(eax, 32, D); case 'lwzux': return ld(eax, 32, D, 1);
      case 'lbz': return ld(ea, 8, D); case 'lbzu': return ld(ea, 8, D, 1);
      case 'lbzx': return ld(eax, 8, D); case 'lbzux': return ld(eax, 8, D, 1);
      case 'lhz': return ld(ea, 16, D); case 'lhzu': return ld(ea, 16, D, 1);
      case 'lhzx': return ld(eax, 16, D); case 'lhzux': return ld(eax, 16, D, 1);
      case 'lha': return ld(ea, -16, D); case 'lhau': return ld(ea, -16, D, 1);
      case 'lhax': return ld(eax, -16, D); case 'lhaux': return ld(eax, -16, D, 1);
      case 'stw': return st(ea, 32); case 'stwu': return st(ea, 32, 1);
      case 'stwx': return st(eax, 32); case 'stwux': return st(eax, 32, 1);
      case 'stb': return st(ea, 8); case 'stbu': return st(ea, 8, 1);
      case 'stbx': return st(eax, 8); case 'stbux': return st(eax, 8, 1);
      case 'sth': return st(ea, 16); case 'sthu': return st(ea, 16, 1);
      case 'sthx': return st(eax, 16); case 'sthux': return st(eax, 16, 1);
      case 'lmw': case 'stmw': {
        const o = [...ea, ...set(T1)];
        for (let k = D, off = 0; k < 32; k++, off += 4) {
          if (i.op === 'lmw') o.push(...get(T1), ...c(off), OP.i32_add, ...phys(), ...mem(OP.i32_load), ...bswap32(), ...set(k));
          else o.push(...get(T1), ...c(off), OP.i32_add, ...phys(), ...R(k), ...bswap32(), ...mem(OP.i32_store));
        }
        return o;
      }
      case 'dcbz': {
        const o = [...eax, ...c(~31), OP.i32_and, ...phys(), ...set(T1)];
        for (let k = 0; k < 32; k += 4) o.push(...get(T1), ...c(0), ...mem(OP.i32_store, k));
        return o;
      }
      // SPR / CR
      case 'mfspr':
        if (i.spr === 8) return un(D, get(LR), 0); if (i.spr === 9) return un(D, get(CTR), 0);
        if (i.spr === 1) return un(D, get(XER), 0);
        return un(D, [...c(STATE + S.SPR + i.spr * 4), ...mem(OP.i32_load)], 0);
      case 'mtspr':
        if (i.spr === 8) return un(LR, R(D), 0); if (i.spr === 9) return un(CTR, R(D), 0);
        if (i.spr === 1) return un(XER, R(D), 0);
        return [...c(STATE + S.SPR + i.spr * 4), ...R(D), ...mem(OP.i32_store)];
      case 'mfcr': return un(D, get(CR), 0);
      case 'mtcrf': { let m = 0; for (let f = 0; f < 8; f++) if (i.crm & (0x80 >> f)) m |= 0xf << (28 - 4 * f);
        return un(CR, [...R(D), ...c(m), OP.i32_and, ...get(CR), ...c(~m), OP.i32_and, OP.i32_or], 0); }
      case 'mcrf': return this.setCr(i.crf, [...get(CR), ...c(28 - 4 * i.crfS), OP.i32_shr_u, ...c(0xf), OP.i32_and]);
      case 'crand': case 'crandc': case 'creqv': case 'crnand': case 'crnor': case 'cror': case 'crorc': case 'crxor': {
        const bit = (b) => [...get(CR), ...c(31 - b), OP.i32_shr_u, ...c(1), OP.i32_and];
        const x = bit(A), y = bit(B), ny = [...y, ...c(1), OP.i32_xor];
        const v = { crand: [...x, ...y, OP.i32_and], crandc: [...x, ...ny, OP.i32_and], cror: [...x, ...y, OP.i32_or],
          crorc: [...x, ...ny, OP.i32_or], crxor: [...x, ...y, OP.i32_xor], creqv: [...x, ...y, OP.i32_xor, ...c(1), OP.i32_xor],
          crnand: [...x, ...y, OP.i32_and, ...c(1), OP.i32_xor], crnor: [...x, ...y, OP.i32_or, ...c(1), OP.i32_xor] }[i.op];
        const s = 31 - D;
        return un(CR, [...get(CR), ...c(~(1 << s)), OP.i32_and, ...v, ...c(s), OP.i32_shl, OP.i32_or], 0);
      }
      case 'mfmsr': return un(D, [...c(STATE + S.MSR), ...mem(OP.i32_load)], 0);
      case 'mtmsr': return [...c(STATE + S.MSR), ...R(D), ...mem(OP.i32_store)];
      case 'mftb': return un(D, [...c(i.spr), OP.call, ...uleb(this.imp.mftb)], 0);
      case 'sc': return [...flush(), ...c(STATE + S.PC), ...c(i.pc + 4), ...mem(OP.i32_store), OP.call, ...uleb(this.imp.sc), ...reload()];
      // branches
      case 'b': {
        const next = i.pc + 4;
        if (i.lk) {
          if (i.target === next) return un(LR, c(next), 0); // "bl $+4" = get PC idiom
          return [...un(LR, c(next), 0), ...this.call(i.target)];
        }
        return this.jump(i.target, ctx);
      }
      case 'bc': {
        const next = i.pc + 4;
        const body = i.lk ? [...un(LR, c(next), 0), ...this.call(i.target)] : this.jump(i.target, ctx);
        // if adds one label level for any `br` inside
        const fixed = i.lk ? body : this.jumpIn(i.target, ctx, 1);
        return [...this.cond(i), OP.if, VOID, ...fixed, OP.end];
      }
      case 'bclr': case 'bcctr': {
        const next = i.pc + 4;
        const tgtReg = i.op === 'bclr' ? LR : CTR;
        let body;
        if (i.lk) body = [...get(tgtReg), ...c(~3), OP.i32_and, ...set(T1), ...un(LR, c(next), 0),
          ...flush(), ...get(T1), OP.call, ...uleb(this.imp.icall), ...reload()];
        else if (i.op === 'bclr') body = [...flush(), OP.return];
        else body = [...flush(), ...get(CTR), ...c(~3), OP.i32_and, OP.call, ...uleb(this.imp.icall), OP.return];
        if ((i.d & 0x14) === 0x14) return body;
        return [...this.cond(i), OP.if, VOID, ...body, OP.end];
      }
      default: {
        if (NOPS.has(i.op)) return [];
        const fp = i.op ? emitFpu(this, i) : null;
        if (fp) return fp;
      }
        this.stats.unimplemented.set(i.op ?? `op${i.w >>> 26}`, (this.stats.unimplemented.get(i.op ?? `op${i.w >>> 26}`) ?? 0) + 1);
        return [...flush(), ...c(i.pc), ...c(i.w), OP.call, ...uleb(this.imp.unimpl), OP.unreachable];
    }
  }
  jumpIn(tgt, ctx, extra) { return this.jump(tgt, { ...ctx, loopDepth: ctx.loopDepth + extra }); }
}
