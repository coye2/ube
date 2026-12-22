// Static recompiler: Gekko PowerPC machine code -> WebAssembly.
// Guest registers live in the CPU state block at address 0 of linear memory, so there is
// nothing to save/restore around calls and any number of modules interoperate. Memory and
// compare operations go through small per-module helper functions to keep code compact.
import { ModuleBuilder, OP, T, VOID, sleb, uleb } from './wasm.js';
import { decode, mask, NOPS, RAM_MASK, RAM_BASE, STATE, S, MEM_PAGES, LOCKED, S_SR, S_TICK, S_RESUME, S_DECW } from './ppc.js';
import { emitFpu, isFpr, fpSlot, buildFpuHelpers } from './recomp-fpu.js';

// Virtual register ids: 0-31 GPR, 32 LR, 33 CTR, 34 CR, 35 XER; FPRs via recomp-fpu (41..104).
export const LR = 32, CTR = 33, CR = 34, XER = 35;
// wasm locals (temps only)
export const BLK = 0, T0 = 1, T1 = 2, T2 = 3, T64 = 4, FT0 = 5, FT1 = 6, I64B = 7;
const LOCALS = [T.i32, T.i32, T.i32, T.i32, T.i64, T.f64, T.f64, T.i64];
const CA_BIT = 0x20000000;
const I64_ADD = 0x7c;

export const c = (v) => [OP.i32_const, ...sleb(v | 0)];
const slot = (r) => STATE + (r < 32 ? r * 4 : [S.LR, S.CTR, S.CR, S.XER][r - 32]);
// guest register read / write (write: code leaves the value on the stack)
export const get = (r) => isFpr(r) ? [OP.i32_const, 0, 0x2b, 3, ...uleb(fpSlot(r))] : [OP.i32_const, 0, OP.i32_load, 2, ...uleb(slot(r))];
export const wr = (r, code) => isFpr(r) ? [OP.i32_const, 0, ...code, 0x39, 3, ...uleb(fpSlot(r))] : [OP.i32_const, 0, ...code, OP.i32_store, 2, ...uleb(slot(r))];
// wasm locals
export const lget = (l) => [OP.local_get, l];
export const lset = (l) => [OP.local_set, l];
export const ltee = (l) => [OP.local_tee, l];
export const mem = (op, off = 0) => [op, 0, ...uleb(off)];

// instructions after which control may come back from elsewhere (other code, other threads)
const isCall = (i) => i.op === 'sc' || (i.lk && (i.op === 'b' || i.op === 'bc' || i.op === 'bclr' || i.op === 'bcctr'));

export class Recompiler {
  constructor(readWord /* (addr)=>u32 */, inText /* (addr)=>bool */) {
    this.read = readWord; this.inText = inText;
    this.entries = new Set(); this.stats = { functions: 0, instructions: 0, unimplemented: new Map() };
    this.slots = null; // Map addr -> table slot for functions in other modules
  }

  scanCalls(ranges) {
    for (const [lo, hi] of ranges) for (let pc = lo; pc < hi; pc += 4) {
      const w = this.read(pc);
      if ((w >>> 26) === 18 && (w & 1)) { const t = decode(w, pc).target; if (this.inText(t)) this.entries.add(t); }
    }
  }

  discover(entry) {
    const seen = new Map(), leaders = new Set([entry]), work = [entry];
    while (work.length) {
      let pc = work.pop();
      while (!seen.has(pc) && this.inText(pc)) {
        if (pc !== entry && this.entries.has(pc)) break;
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
          if ((i.d & 0x14) === 0x14) break;
          pc += 4; continue;
        }
        if (i.op === null || i.op === 'rfi') break;
        if (isCall(i)) leaders.add(pc + 4); // return sites are resume points
        pc += 4;
      }
    }
    const addrs = [...seen.keys()].sort((x, y) => x - y), blocks = [];
    let cur = null;
    for (const a of addrs) {
      if (!cur || leaders.has(a) || a !== cur.end) { cur = { start: a, end: a, insns: [] }; blocks.push(cur); }
      cur.insns.push(seen.get(a)); cur.end = a + 4;
    }
    return blocks;
  }

  // Build one module. `table` (optional): { slotOf: Map addr->slot, size } to share a funcref
  // table between modules: this module's functions are placed at their slots and calls to
  // functions compiled elsewhere go through call_indirect.
  compileModule(entryList, table = null, fnName = (a) => 'f_' + a.toString(16).padStart(8, '0')) {
    const mb = new ModuleBuilder();
    mb.importMemory('env', 'mem', MEM_PAGES, !!this.shared);
    if (table) mb.importTable('env', 'tbl', table.size);
    this.imp = {
      icall: mb.importFunc('env', 'icall', [T.i32], []),
      unimpl: mb.importFunc('env', 'unimpl', [T.i32, T.i32], []),
      mftb: mb.importFunc('env', 'mftb', [T.i32], [T.i32]),
      sc: mb.importFunc('env', 'sc', [], []),
      mmio_r: mb.importFunc('env', 'mmio_r', [T.i32, T.i32], [T.i32]),
      mmio_w: mb.importFunc('env', 'mmio_w', [T.i32, T.i32, T.i32], []),
      tick: mb.importFunc('env', 'tick', [T.i32], []),
      rfi: mb.importFunc('env', 'rfi', [], []),
    };
    this.h = buildHelpers(mb, this.imp);
    Object.assign(this.h, buildFpuHelpers(mb, this.h));
    this.voidType = mb.type([], []);
    this.table = table;
    this.index = new Map();
    for (const e of entryList) this.index.set(e, mb.declare([], []));
    for (const e of entryList) {
      mb.define(this.index.get(e), LOCALS, this.compileFunction(e));
      mb.exportFunc(fnName(e), this.index.get(e));
      this.stats.functions++;
    }
    if (table) for (const e of entryList) mb.elem(table.slotOf.get(e), this.index.get(e));
    return mb.build();
  }

  compileFunction(entry) {
    const blocks = this.discover(entry);
    if (!blocks.length) {
      (this.stats.emptyEntries ??= []).push(entry >>> 0);
      return [...c(entry), ...c(0), OP.call, ...uleb(this.imp.unimpl), OP.unreachable];
    }
    const bidx = new Map(blocks.map((b, k) => [b.start, k]));
    const N = blocks.length, o = [];
    const push = (arr) => { for (let k = 0; k < arr.length; k++) o.push(arr[k]); };
    // Resume sites: after calls and at loop targets (where interrupts are taken). If guest code
    // elsewhere asks to continue at one of these (thread switch back, longjmp), a pending resume pc
    // makes each frame return until the frame that contains it, which jumps there.
    const sites = new Set();
    for (const b of blocks) for (const i of b.insns) {
      if (isCall(i) && bidx.has(i.pc + 4)) sites.add(i.pc + 4);
      if ((i.op === 'b' || i.op === 'bc') && !i.lk && i.target <= i.pc && bidx.has(i.target)) sites.add(i.target);
    }
    if (N === 1 && !sites.size && !blocks[0].insns.some(isCall)) { // straight-line function: no dispatcher
      push([OP.loop, VOID]); // keep label depth 0 = restart (only reached by a self-branch)
      const ctx = { loopDepth: 0, bidx };
      for (const i of blocks[0].insns) { this.stats.instructions++; push(this.insn(i, ctx)); }
      const last = blocks[0].insns[blocks[0].insns.length - 1];
      if (!this.ends(last)) push(this.jump(blocks[0].end, ctx));
      push([OP.end]);
      return o;
    }
    const M = N + 1; // blocks + resume dispatcher
    push([...c(bidx.get(entry)), ...lset(BLK), OP.loop, VOID]);
    for (let k = 0; k < M; k++) o.push(OP.block, VOID);
    push([...lget(BLK), OP.br_table, ...uleb(M)]);
    for (let k = 0; k < M; k++) push(uleb(k));
    push(uleb(M - 1));
    blocks.forEach((blk, k) => {
      o.push(OP.end);
      const ctx = { loopDepth: M - 1 - k, bidx, resumeBlk: N };
      for (const i of blk.insns) { this.stats.instructions++; push(this.insn(i, ctx)); }
      const last = blk.insns[blk.insns.length - 1];
      if (!this.ends(last) && !(k + 1 < N && blocks[k + 1].start === blk.end)) push(this.jump(blk.end, ctx));
      else if (k === N - 1 && !this.ends(last)) push(this.jump(blk.end, ctx));
    });
    // resume dispatcher: pending pc in this function -> clear it and go there; otherwise return (keep unwinding)
    o.push(OP.end);
    push([...c(0), ...mem(OP.i32_load, STATE + S_RESUME), ...lset(T0)]);
    for (const site of sites) push([...lget(T0), ...c(site), OP.i32_eq, OP.if, VOID, ...c(0), ...c(0), ...mem(OP.i32_store, STATE + S_RESUME),
      ...c(bidx.get(site)), ...lset(BLK), OP.br, 1, OP.end]);
    push([OP.return]);
    o.push(OP.end);
    return o;
  }
  ends(last) { return (last.op === 'b' && !last.lk) || ((last.op === 'bclr' || last.op === 'bcctr') && !last.lk && (last.d & 0x14) === 0x14); }

  // after a call: if a resume is pending, go to this function's resume dispatcher
  chk(ctx, extra = 0) {
    if (ctx.resumeBlk === undefined) return [];
    return [...c(0), ...mem(OP.i32_load, STATE + S_RESUME), OP.if, VOID, ...c(ctx.resumeBlk), ...lset(BLK), OP.br, ...uleb(ctx.loopDepth + extra + 1), OP.end];
  }
  jump(tgt, ctx) {
    if (ctx.bidx.has(tgt)) {
      if (ctx.resumeBlk === undefined && ctx.bidx.size === 1) return [OP.br, ...uleb(ctx.loopDepth)];
      return [...c(ctx.bidx.get(tgt)), ...lset(BLK), OP.br, ...uleb(ctx.loopDepth)];
    }
    return [...this.callTo(tgt), OP.return];
  }
  callTo(tgt) {
    if (this.index.has(tgt)) return [OP.call, ...uleb(this.index.get(tgt))];
    if (this.table && this.table.slotOf.has(tgt)) return [...c(this.table.slotOf.get(tgt)), OP.call_indirect, ...uleb(this.voidType), 0];
    if (!this.inText(tgt) && !isRam(tgt)) return [...c(tgt), ...c(0), OP.call, ...uleb(this.imp.unimpl), OP.unreachable];
    return [...c(tgt), OP.call, ...uleb(this.imp.icall)];
  }

  // Backward branch: count down the run budget so the host can stop/interrupt the game.
  backedge(i, ctx, extra = 0) { return i.target <= i.pc ? [...c(i.target), OP.call, ...uleb(this.h.bump), ...this.chk(ctx, extra)] : []; }
  setCr(f, nibbleCode) { return [...nibbleCode, ...c(28 - 4 * f), OP.call, ...uleb(this.h.setcr)]; }
  cmpNib(x, y, uns) { return [...x, ...y, OP.call, ...uleb(uns ? this.h.cmpu : this.h.cmps)]; }
  record(reg) { return [...get(reg), OP.call, ...uleb(this.h.rec)]; }
  setCa(bitCode) { return [...bitCode, OP.call, ...uleb(this.h.setca)]; }
  getCa() { return [...get(XER), ...c(29), OP.i32_shr_u, ...c(1), OP.i32_and]; }
  add3(dst, x, y, cin) { // dst = x + y + cin, carry -> XER[CA]
    const u64 = (e) => [...e, OP.i64_extend_i32_u];
    return [...u64(x), ...u64(y), I64_ADD, ...u64(cin), I64_ADD, ...lset(T64),
      ...wr(dst, [...lget(T64), OP.i32_wrap_i64]), ...this.setCa([...lget(T64), OP.i64_const, 32, OP.i64_shr_u, OP.i32_wrap_i64])];
  }
  cond(i) {
    const BO = i.d, o = [], parts = [];
    if (i.op !== 'bcctr' && !(BO & 4)) {
      o.push(...wr(CTR, [...get(CTR), ...c(1), OP.i32_sub]));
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
    const R = get, rA0 = i.a ? R(i.a) : c(0), D = i.d, A = i.a, B = i.b, h = this.h;
    const ea = [...rA0, ...c(i.simm), OP.i32_add], eax = [...rA0, ...R(B), OP.i32_add];
    const call = (f) => [OP.call, ...uleb(f)];
    const ldFn = { 32: h.ld32, 8: h.ld8, 16: h.ld16, [-16]: h.ld16s };
    const stFn = { 32: h.st32, 8: h.st8, 16: h.st16 };
    const ld = (addr, kind, d, upd) => upd
      ? [...addr, ...lset(T0), ...wr(d, [...lget(T0), ...call(ldFn[kind])]), ...wr(A, lget(T0))]
      : wr(d, [...addr, ...call(ldFn[kind])]);
    const st = (addr, kind, upd) => upd
      ? [...addr, ...lset(T0), ...lget(T0), ...R(D), ...call(stFn[kind]), ...wr(A, lget(T0))]
      : [...addr, ...R(D), ...call(stFn[kind])];
    const un = (dst, code, rc = i.rc) => [...wr(dst, code), ...(rc ? this.record(dst) : [])];
    const bin = (dst, x, y, op) => un(dst, [...x, ...y, op]);
    const not = (e) => [...e, ...c(-1), OP.i32_xor];
    const rot = (x, sh) => [...x, ...sh, OP.i32_rotl];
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
      case 'divw': return un(D, [...R(A), ...R(B), ...call(h.divw)]);
      case 'divwu': return un(D, [...R(A), ...R(B), ...call(h.divwu)]);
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
      case 'slw': case 'srw':
        return un(A, [...R(D), ...R(B), i.op === 'slw' ? OP.i32_shl : OP.i32_shr_u, ...c(0),
          ...R(B), ...c(32), OP.i32_and, OP.i32_eqz, OP.select]);
      case 'srawi': case 'sraw': // helper writes rA and CA
        return [...R(D), ...(i.op === 'srawi' ? c(B) : [...R(B), ...c(63), OP.i32_and]), ...c(slot(A)), ...call(h.sraw), ...rc(A)];
      case 'rlwinm': return un(A, [...rot(R(D), c(B)), ...c(mask(i.mb, i.me)), OP.i32_and]);
      case 'rlwnm': return un(A, [...rot(R(D), R(B)), ...c(mask(i.mb, i.me)), OP.i32_and]);
      case 'rlwimi': { const m = mask(i.mb, i.me);
        return un(A, [...rot(R(D), c(B)), ...c(m), OP.i32_and, ...R(A), ...c(~m), OP.i32_and, OP.i32_or]); }
      case 'cmpi': return this.setCr(i.crf, this.cmpNib(R(A), c(i.simm), false));
      case 'cmpli': return this.setCr(i.crf, this.cmpNib(R(A), c(i.uimm), true));
      case 'cmp': return this.setCr(i.crf, this.cmpNib(R(A), R(B), false));
      case 'cmpl': return this.setCr(i.crf, this.cmpNib(R(A), R(B), true));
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
      case 'lmw': case 'stmw': return [...ea, ...c(D), ...call(i.op === 'lmw' ? h.lmw : h.stmw)];
      case 'dcbz': return [...eax, ...call(h.dcbz)];
      case 'mfspr':
        if (i.spr === 8) return un(D, R(LR), 0); if (i.spr === 9) return un(D, R(CTR), 0);
        if (i.spr === 1) return un(D, R(XER), 0);
        return un(D, [...c(0), ...mem(OP.i32_load, STATE + S.SPR + i.spr * 4)], 0);
      case 'mtspr':
        if (i.spr === 8) return un(LR, R(D), 0); if (i.spr === 9) return un(CTR, R(D), 0);
        if (i.spr === 1) return un(XER, R(D), 0);
        if (i.spr === 22) return [...c(0), ...R(D), ...mem(OP.i32_store, STATE + S.SPR + 22 * 4),
          ...c(0), ...c(0), ...mem(OP.i32_load, STATE + S_DECW), ...c(1), OP.i32_add, ...mem(OP.i32_store, STATE + S_DECW)];
        return [...c(0), ...R(D), ...mem(OP.i32_store, STATE + S.SPR + i.spr * 4)];
      case 'mfcr': return un(D, R(CR), 0);
      case 'mtcrf': { let m = 0; for (let f = 0; f < 8; f++) if (i.crm & (0x80 >> f)) m |= 0xf << (28 - 4 * f);
        return un(CR, [...R(D), ...c(m), OP.i32_and, ...R(CR), ...c(~m), OP.i32_and, OP.i32_or], 0); }
      case 'mcrf': return this.setCr(i.crf, [...R(CR), ...c(28 - 4 * i.crfS), OP.i32_shr_u, ...c(0xf), OP.i32_and]);
      case 'crand': case 'crandc': case 'creqv': case 'crnand': case 'crnor': case 'cror': case 'crorc': case 'crxor': {
        const bit = (b) => [...R(CR), ...c(31 - b), OP.i32_shr_u, ...c(1), OP.i32_and];
        const x = bit(A), y = bit(B), ny = [...y, ...c(1), OP.i32_xor];
        const v = { crand: [...x, ...y, OP.i32_and], crandc: [...x, ...ny, OP.i32_and], cror: [...x, ...y, OP.i32_or],
          crorc: [...x, ...ny, OP.i32_or], crxor: [...x, ...y, OP.i32_xor], creqv: [...x, ...y, OP.i32_xor, ...c(1), OP.i32_xor],
          crnand: [...x, ...y, OP.i32_and, ...c(1), OP.i32_xor], crnor: [...x, ...y, OP.i32_or, ...c(1), OP.i32_xor] }[i.op];
        const s = 31 - D;
        return un(CR, [...R(CR), ...c(~(1 << s)), OP.i32_and, ...v, ...c(s), OP.i32_shl, OP.i32_or], 0);
      }
      case 'lwarx': return ld(eax, 32, D);
      case 'stwcx.': return [...st(eax, 32), ...this.setCr(0, [...R(XER), ...c(31), OP.i32_shr_u, ...c(2), OP.i32_or])];
      case 'mtsr': return [...c(0), ...R(D), ...mem(OP.i32_store, STATE + S_SR + (A & 15) * 4)];
      case 'mtsrin': return [...R(B), ...c(28), OP.i32_shr_u, ...c(2), OP.i32_shl, ...R(D), ...mem(OP.i32_store, STATE + S_SR)];
      case 'mfsr': return un(D, [...c(0), ...mem(OP.i32_load, STATE + S_SR + (A & 15) * 4)], 0);
      case 'mfsrin': return un(D, [...R(B), ...c(28), OP.i32_shr_u, ...c(2), OP.i32_shl, ...mem(OP.i32_load, STATE + S_SR)], 0);
      case 'rfi': return [...call(this.imp.rfi), OP.return]; // interrupts are delivered as nested calls
      case 'mfmsr': return un(D, [...c(0), ...mem(OP.i32_load, STATE + S.MSR)], 0);
      case 'mtmsr': return [...c(0), ...R(D), ...mem(OP.i32_store, STATE + S.MSR)];
      case 'mftb': return un(D, [...c(i.spr), ...call(this.imp.mftb)], 0);
      case 'sc': return [...c(0), ...c(i.pc + 4), ...mem(OP.i32_store, STATE + S.PC), ...call(this.imp.sc), ...this.chk(ctx)];
      case 'b': {
        const next = i.pc + 4;
        if (i.lk) {
          if (i.target === next) return un(LR, c(next), 0);
          return [...un(LR, c(next), 0), ...this.callTo(i.target), ...this.chk(ctx)];
        }
        return [...this.backedge(i, ctx), ...this.jump(i.target, ctx)];
      }
      case 'bc': {
        const next = i.pc + 4;
        const body = i.lk ? [...un(LR, c(next), 0), ...this.callTo(i.target), ...this.chk(ctx, 1)] : [...this.backedge(i, ctx, 1), ...this.jump(i.target, { ...ctx, loopDepth: ctx.loopDepth + 1 })];
        return [...this.cond(i), OP.if, VOID, ...body, OP.end];
      }
      case 'bclr': case 'bcctr': {
        const next = i.pc + 4, tgtReg = i.op === 'bclr' ? LR : CTR;
        let body;
        const cond = (i.d & 0x14) !== 0x14;
        if (i.lk) body = [...R(tgtReg), ...c(~3), OP.i32_and, ...lset(T1), ...un(LR, c(next), 0), ...lget(T1), ...call(this.imp.icall), ...this.chk(ctx, cond ? 1 : 0)];
        else if (i.op === 'bclr') body = [OP.return];
        else body = [...R(CTR), ...c(~3), OP.i32_and, ...call(this.imp.icall), OP.return];
        if ((i.d & 0x14) === 0x14) return body;
        return [...this.cond(i), OP.if, VOID, ...body, OP.end];
      }
      default: {
        if (NOPS.has(i.op)) return [];
        const fp = i.op ? emitFpu(this, i) : null;
        if (fp) return fp;
        const op6 = i.w >>> 26, key = i.op ?? (op6 === 31 || op6 === 19 || op6 === 63 || op6 === 4 ? `op${op6}:${(i.w >>> 1) & 0x3ff}` : `op${op6}`);
        this.stats.unimplemented.set(key, (this.stats.unimplemented.get(key) ?? 0) + 1);
        return [...c(i.pc), ...c(i.w), ...call(this.imp.unimpl), OP.unreachable];
      }
    }
  }
}

// ---- per-module helper functions (integer side) ----
const L = (n) => [OP.local_get, n], LS = (n) => [OP.local_set, n], LT = (n) => [OP.local_tee, n];
// physical offset of a guest address (locked cache 0xE0xxxxxx -> LOCKED region); RAM_BASE goes in the memarg
export const physL = (n) => [...L(n), ...c(0x3fff), OP.i32_and, ...c(LOCKED), OP.i32_or, ...L(n), ...c(RAM_MASK), OP.i32_and, ...L(n), ...c(24), OP.i32_shr_u, ...c(0xe0), OP.i32_eq, OP.select];
export const isRam = (a) => (a >>> 0) >= 0x80000000 && (a >>> 0) < 0x81800000;
const mmioCheck = (n) => [...L(n), ...c(26), OP.i32_shr_u, ...c(0x33), OP.i32_eq];
export const bsw32 = (t) => [...LT(t), ...c(0xff00ff00), OP.i32_and, ...c(8), OP.i32_rotl, ...L(t), ...c(0x00ff00ff), OP.i32_and, ...c(8), OP.i32_rotr, OP.i32_or];
export const bsw16 = (t) => [...LT(t), ...c(0xff), OP.i32_and, ...c(8), OP.i32_shl, ...L(t), ...c(8), OP.i32_shr_u, ...c(0xff), OP.i32_and, OP.i32_or];
const XERM = [...c(0), ...mem(OP.i32_load, STATE + S.XER)];
const CRM = [...c(0), ...mem(OP.i32_load, STATE + S.CR)];

function buildHelpers(mb, imp) {
  const I = T.i32, h = {};
  const def = (name, params, results, locals, body) => { h[name] = mb.declare(params, results); mb.define(h[name], locals, body); };
  // loads/stores: hardware registers go to the host, everything else to RAM (big-endian)
  const ldR = (size, ram) => [...mmioCheck(0), OP.if, T.i32, ...L(0), ...c(size), OP.call, ...uleb(imp.mmio_r), OP.else, ...ram, OP.end];
  const stR = (size, ram) => [...mmioCheck(0), OP.if, VOID, ...L(0), ...c(size), ...L(1), OP.call, ...uleb(imp.mmio_w), OP.else, ...ram, OP.end];
  def('ld32', [I], [I], [I], ldR(4, [...physL(0), ...mem(OP.i32_load, RAM_BASE), ...bsw32(1)]));
  def('ld16', [I], [I], [I], ldR(2, [...physL(0), ...mem(OP.i32_load16_u, RAM_BASE), ...bsw16(1)]));
  def('ld16s', [I], [I], [], [...L(0), OP.call, ...uleb(h.ld16), OP.i32_extend16_s]);
  def('ld8', [I], [I], [], ldR(1, [...physL(0), ...mem(OP.i32_load8_u, RAM_BASE)]));
  def('st32', [I, I], [], [], stR(4, [...physL(0), ...L(1), ...bsw32(1), ...mem(OP.i32_store, RAM_BASE)]));
  def('st16', [I, I], [], [], stR(2, [...physL(0), ...L(1), ...bsw16(1), ...mem(OP.i32_store16, RAM_BASE)]));
  def('st8', [I, I], [], [], stR(1, [...physL(0), ...L(1), ...mem(OP.i32_store8, RAM_BASE)]));
  // bump(pc): run budget; when it hits zero the host gets control (stop, interrupts, stats)
  def('bump', [I], [], [I], [...c(0), ...c(0), ...mem(OP.i32_load, STATE + S_TICK), ...c(1), OP.i32_sub, OP.local_tee, 0x01, ...mem(OP.i32_store, STATE + S_TICK),
    ...L(1), ...c(0), OP.i32_le_s, OP.if, VOID, ...L(0), OP.call, ...uleb(imp.tick), OP.end]);
  const nib = (lt, gt) => [...c(8), ...c(4), ...c(2), ...L(0), ...L(1), gt, OP.select, ...L(0), ...L(1), lt, OP.select, ...XERM, ...c(31), OP.i32_shr_u, OP.i32_or];
  def('cmps', [I, I], [I], [], nib(OP.i32_lt_s, OP.i32_gt_s));
  def('cmpu', [I, I], [I], [], nib(OP.i32_lt_u, OP.i32_gt_u));
  // setcr(nibble, shift)
  def('setcr', [I, I], [], [], [...c(0), ...CRM, ...c(0xf), ...L(1), OP.i32_shl, ...c(-1), OP.i32_xor, OP.i32_and, ...L(0), ...L(1), OP.i32_shl, OP.i32_or, ...mem(OP.i32_store, STATE + S.CR)]);
  def('rec', [I], [], [], [...L(0), ...c(0), OP.call, ...uleb(h.cmps), ...c(28), OP.call, ...uleb(h.setcr)]);
  // setca(bit)
  def('setca', [I], [], [], [...c(0), ...XERM, ...c(~CA_BIT), OP.i32_and, ...L(0), ...c(29), OP.i32_shl, OP.i32_or, ...mem(OP.i32_store, STATE + S.XER)]);
  // sraw(x, n (0..63), slotA): writes rA and CA
  def('sraw', [I, I, I], [], [], [
    ...L(1), ...c(31), OP.i32_gt_u, OP.if, VOID,
      ...L(0), ...c(0), OP.i32_lt_s, OP.call, ...uleb(h.setca),
      ...L(2), ...L(0), ...c(31), OP.i32_shr_s, ...mem(OP.i32_store),
    OP.else,
      ...L(0), ...c(0), OP.i32_lt_s, ...L(0), ...c(1), ...L(1), OP.i32_shl, ...c(1), OP.i32_sub, OP.i32_and, ...c(0), OP.i32_ne, OP.i32_and, OP.call, ...uleb(h.setca),
      ...L(2), ...L(0), ...L(1), OP.i32_shr_s, ...mem(OP.i32_store),
    OP.end]);
  def('divw', [I, I], [I], [], [...L(1), OP.i32_eqz, ...L(0), ...c(0x80000000), OP.i32_eq, ...L(1), ...c(-1), OP.i32_eq, OP.i32_and, OP.i32_or,
    OP.if, T.i32, ...L(0), ...c(31), OP.i32_shr_s, OP.else, ...L(0), ...L(1), OP.i32_div_s, OP.end]);
  def('divwu', [I, I], [I], [], [...L(1), OP.i32_eqz, OP.if, T.i32, ...c(0), OP.else, ...L(0), ...L(1), OP.i32_div_u, OP.end]);
  // lmw/stmw(ea, firstReg)
  const loopRegs = (body) => [OP.block, VOID, OP.loop, VOID, ...L(1), ...c(32), OP.i32_ge_u, OP.br_if, 1, ...body,
    ...L(0), ...c(4), OP.i32_add, ...LS(0), ...L(1), ...c(1), OP.i32_add, ...LS(1), OP.br, 0, OP.end, OP.end];
  def('lmw', [I, I], [], [], loopRegs([...L(1), ...c(2), OP.i32_shl, ...L(0), OP.call, ...uleb(h.ld32), ...mem(OP.i32_store, STATE)]));
  def('stmw', [I, I], [], [], loopRegs([...L(0), ...L(1), ...c(2), OP.i32_shl, ...mem(OP.i32_load, STATE), OP.call, ...uleb(h.st32)]));
  def('dcbz', [I], [], [], (() => { const o = [...L(0), ...c(~31), OP.i32_and, ...LS(0)];
    for (let k = 0; k < 32; k += 4) o.push(...L(0), ...c(k), OP.i32_add, ...c(0), OP.call, ...uleb(h.st32)); return o; })());
  return h;
}
