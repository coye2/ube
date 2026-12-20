// Runtime: owns guest memory, compiles a DOL to wasm, resolves indirect calls.
// Works in Node and in a browser Worker (sync compile of fragments needs a Worker in browsers).
import { parseDol, loadDol, RAM_MASK, STATE, S, MEM_PAGES, phys, S_TICK } from './ppc.js';
import { Hardware } from './hw.js';
import { isRam } from './recomp.js';
import { Recompiler } from './recomp.js';

export class Runtime {
  constructor(opts = {}) {
    this.memory = new WebAssembly.Memory({ initial: MEM_PAGES });
    this.u8 = new Uint8Array(this.memory.buffer);
    this.dv = new DataView(this.memory.buffer);
    this.fns = new Map();
    this.textRanges = [];
    this.log = opts.log ?? (() => {});
    this.onUnimpl = opts.onUnimpl ?? ((pc, w) => { throw new Error(`unimplemented ${w.toString(16)} @${pc.toString(16)}`); });
    // time base: 40.5 MHz (bus clock / 4), counted from when the runtime was created
    const t0 = (globalThis.performance ?? Date).now();
    this.timeBase = () => ((globalThis.performance ?? Date).now() - t0) * 40500 + (this.tbOffset ?? 0);
    this.mftb = opts.mftb ?? ((spr) => { const t = this.timeBase(); return spr === 269 ? Math.floor(t / 4294967296) | 0 : (t % 4294967296) | 0; });
    this.sc = opts.sc ?? (() => {});
    this.stats = null;
    // guest RAM view for device DMA
    const ram = { read: (a, n) => this.u8.slice(phys(a), phys(a) + n), write: (a, b) => this.u8.set(b, phys(a)) };
    this.hw = opts.hw ?? new Hardware({ ram });
    this.tickEvery = opts.tickEvery ?? 0x40000000;
    this.onTick = opts.onTick ?? null;
    this.ticks = 0; this.hot = new Map();
    this.dv.setInt32(STATE + S_TICK, this.tickEvery, true);
  }
  physOf(a) { return phys(a); }
  read32(a) { return this.dv.getUint32(phys(a)); }
  inText(a) { return this.textRanges.some(([lo, hi]) => a >= lo && a < hi); }

  loadDolBytes(bytes) {
    this.dol = parseDol(bytes);
    loadDol(this.dol, bytes, this.u8);
    this.textRanges = this.dol.sections.filter((s) => s.text).map((s) => [s.addr >>> 0, (s.addr + s.size) >>> 0]);
    return this.dol;
  }
  // Raw code at an address (for tests).
  loadRaw(addr, words) {
    words.forEach((w, k) => this.dv.setUint32(phys(addr + 4 * k), w >>> 0));
    this.textRanges.push([addr >>> 0, (addr + 4 * words.length) >>> 0]);
  }

  imports() {
    return { env: {
      mem: this.memory, tbl: this.table,
      icall: (addr) => this.icall(addr >>> 0),
      unimpl: (pc, w) => this.onUnimpl(pc >>> 0, w >>> 0),
      mftb: (which) => this.mftb(which),
      sc: () => this.sc(this),
      mmio_r: (a, size) => this.hw.read(a >>> 0, size) | 0,
      mmio_w: (a, size, v) => this.hw.write(a >>> 0, size, v >>> 0),
      tick: (pc) => this.tick(pc >>> 0),
      rfi: () => this.rfi(),
    } };
  }
  // Called when the run budget runs out (on a backward branch at guest address pc).
  tick(pc) {
    this.ticks++; this.hot.set(pc, (this.hot.get(pc) ?? 0) + 1);
    this.dv.setInt32(STATE + S_TICK, this.tickEvery, true);
    this.onTick?.(pc);
    if (this.interrupts) this.checkInterrupts(pc);
  }

  // ---- exceptions / interrupts ----
  // Interrupts are taken at backward branches (the loop target pc is SRR0). The handler runs as a
  // nested call; an rfi back to the interrupted pc returns from it. An rfi elsewhere is a jump
  // (the OS uses rfi to enter handlers and to switch threads).
  sprw(n, v) { const o = STATE + S.SPR + n * 4; if (v === undefined) return this.dv.getUint32(o, true); this.dv.setUint32(o, v >>> 0, true); }
  checkInterrupts(pc) {
    this.hw.update((globalThis.performance ?? Date).now());
    const msr = this.spr('MSR');
    if (!(msr & 0x8000)) return;                      // MSR[EE] off
    // decrementer (SPR 22): a new value written by the game arms it
    const dec = this.sprw(22);
    if (this.decShadow === undefined) { this.decShadow = dec; this.decDeadline = Infinity; }
    if (dec !== this.decShadow) { this.decShadow = dec; this.decDeadline = (dec & 0x80000000) ? Infinity : this.timeBase() + dec; }
    if (this.timeBase() >= this.decDeadline) { this.decDeadline = Infinity; this.sprw(22, 0xffffffff); this.decShadow = 0xffffffff; return this.exception(0x900, pc); }
    if (this.hw.pending()) return this.exception(0x500, pc);
  }
  exception(vec, pc) {
    this.excCount = (this.excCount ?? 0) + 1;
    (this.excByVec ??= new Map()).set(vec, (this.excByVec.get(vec) ?? 0) + 1);
    const msr = this.spr('MSR');
    this.sprw(26, pc); this.sprw(27, msr & 0x87c0ffff);
    this.spr('MSR', msr & ~0x8000 & ~0x2000 & ~0x30);  // EE, FP, IR/DR off
    const frame = { pc: this.norm(pc), kind: 'exc' };
    (this.excStack ??= []).push(frame);
    try { this.icall(0x80000000 | vec); }
    catch (e) { if (!(e instanceof Resume && e.frame === frame)) { this.excStack.pop(); throw e; } }
    this.excStack.pop();
  }
  rfi() {
    // Frames: 'exc' = an interrupt (resume address = interrupted pc); 'jump' = an rfi used as a jump
    // (resume address = the LR at that moment, i.e. where the jumping function returns to, as in the
    // OS's real-mode calls). An rfi to the top frame's address returns; to a deeper one unwinds to it.
    const target = this.norm(this.sprw(26) & ~3);
    const st = (this.excStack ??= []);
    const h = (v) => (v >>> 0).toString(16);
    const cur = this.dv.getUint32(this.physOf(0x800000d4));
    const kind = st.length && st[st.length - 1].pc === target ? 'return' : st.some((f) => f.pc === target) ? 'unwind' : 'jump';
    (this.rfiLog ??= []).push(`${kind} → ${h(target)} msr ${h(this.sprw(27))} lr ${h(this.spr('LR'))} r1 ${h(this.reg(1))} r3 ${h(this.reg(3))} ctx ${h(cur)} frames ${st.length}`);
    if (this.rfiLog.length > 12) this.rfiLog.shift();
    this.spr('MSR', this.sprw(27));
    if (st.length && st[st.length - 1].pc === target) return;
    for (let k = st.length - 1; k >= 0; k--) if (st[k].pc === target) {
      if (st.slice(k + 1).some((f) => f.kind === 'exc')) this.lossySwitches = (this.lossySwitches ?? 0) + 1;
      throw new Resume(st[k]);
    }
    this.rfiJumps = (this.rfiJumps ?? 0) + 1;
    const frame = { pc: this.norm(this.spr('LR') & ~3), kind: 'jump' };
    st.push(frame);
    try { this.icall(target); }
    catch (e) { if (!(e instanceof Resume && e.frame === frame)) { st.splice(st.indexOf(frame)); throw e; } }
    st.splice(st.indexOf(frame));
  }

  // Recompile every reachable function, in chunks of about `chunkInsns` instructions.
  // Each chunk is its own wasm module; all share one funcref table so they call each other directly.
  *compileSteps(extraEntries = [], chunkInsns = 120000) {
    const t0 = Date.now();
    const rc = new Recompiler((a) => this.read32(a), (a) => this.inText(a));
    if (this.dol) rc.entries.add(this.dol.entry);
    extraEntries.forEach((e) => rc.entries.add(e >>> 0));
    rc.scanCalls(this.textRanges);
    const list = [...rc.entries].sort((a, b) => a - b);
    const slotOf = new Map(list.map((e, k) => [e, k]));
    this.table = new WebAssembly.Table({ element: 'anyfunc', initial: list.length + 16 });
    this.slotOf = slotOf; this.recomp = rc;
    const textWords = this.textRanges.reduce((n, [lo, hi]) => n + (hi - lo) / 4, 0);
    const perChunk = Math.max(1, Math.round(chunkInsns / Math.max(1, textWords / list.length)));
    let wasmBytes = 0, translateMs = 0, compileMs = 0, modules = 0;
    for (let k = 0; k < list.length; k += perChunk) {
      const chunk = list.slice(k, k + perChunk);
      const a = Date.now();
      const bytes = rc.compileModule(chunk, { slotOf, size: this.table.length });
      const b = Date.now();
      const mod = yield bytes; // caller compiles (sync or async) and sends the Module back
      const inst = new WebAssembly.Instance(mod, this.imports());
      for (const e of chunk) this.fns.set(e, inst.exports['f_' + e.toString(16).padStart(8, '0')]);
      wasmBytes += bytes.length; translateMs += b - a; compileMs += Date.now() - b; modules++;
      this.progress?.({ done: Math.min(k + perChunk, list.length), total: list.length, modules });
    }
    this.stats = { ...rc.stats, wasmBytes, translateMs, wasmCompileMs: compileMs, modules, totalMs: Date.now() - t0 };
    return this.stats;
  }
  compileAll(extraEntries = [], chunkInsns) {
    const it = this.compileSteps(extraEntries, chunkInsns);
    let r = it.next();
    while (!r.done) r = it.next(new WebAssembly.Module(r.value));
    return r.value;
  }
  async compileAllAsync(extraEntries = [], { chunkInsns, onProgress } = {}) {
    this.progress = onProgress;
    const it = this.compileSteps(extraEntries, chunkInsns);
    let r = it.next();
    while (!r.done) r = it.next(await WebAssembly.compile(r.value));
    return r.value;
  }

  // Indirect call to an address with no compiled entry: compile a fragment on demand.
  // physical (MMU off, 0x0xxxxxxx) and uncached (0xCxxxxxxx) RAM addresses run the same code as 0x8xxxxxxx
  norm(a) { a >>>= 0; return (a < 0x01800000 || (a >= 0xc0000000 && a < 0xc1800000)) ? ((a & 0x01ffffff) | 0x80000000) >>> 0 : a; }
  icall(addr) {
    addr = this.norm(addr);
    (this.callLog ??= []).push(addr); if (this.callLog.length > 12) this.callLog.shift();
    let f = this.fns.get(addr);
    if (!f) {
      if (!this.inText(addr) && !isRam(addr)) return this.onUnimpl(addr, 0);
      // code outside the DOL (copied into RAM at run time, e.g. exception vectors) is compiled from RAM
      const rc = new Recompiler((a) => this.read32(a), (a) => this.inText(a) || isRam(a));
      for (const e of this.recomp.entries) rc.entries.add(e);
      rc.entries.add(addr);
      const slot = this.table.grow(1);
      this.slotOf.set(addr, slot);
      const bytes = rc.compileModule([addr], { slotOf: this.slotOf, size: this.table.length });
      const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), this.imports());
      f = inst.exports['f_' + addr.toString(16).padStart(8, '0')];
      this.fns.set(addr, f); this.fragments = (this.fragments ?? 0) + 1;
      this.log(`fragment compiled @${addr.toString(16)}`);
    }
    f();
  }

  // Guest CPU state (little-endian in the state block).
  reg(n, v) { if (v === undefined) return this.dv.getInt32(STATE + n * 4, true); this.dv.setInt32(STATE + n * 4, v | 0, true); }
  spr(name, v) { const o = STATE + S[name]; if (v === undefined) return this.dv.getUint32(o, true); this.dv.setUint32(o, v >>> 0, true); }
  fpr(r, slot, bits) { const o = STATE + S.FPR + r * 16 + slot * 8;
    if (bits === undefined) return this.dv.getBigUint64(o, true); this.dv.setBigUint64(o, BigInt.asUintN(64, bits), true); }
  gqr(n, v) { const o = STATE + S.SPR + (912 + n) * 4; if (v === undefined) return this.dv.getUint32(o, true); this.dv.setUint32(o, v >>> 0, true); }
  call(addr) { this.icall(addr >>> 0); }
}

class Resume extends Error { constructor(frame) { super('resume'); this.frame = frame; } }
