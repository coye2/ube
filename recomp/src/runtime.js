// Runtime: owns guest memory, compiles a DOL to wasm, resolves indirect calls.
// Works in Node and in a browser Worker (sync compile of fragments needs a Worker in browsers).
import { parseDol, loadDol, RAM_MASK, STATE, S, MEM_PAGES, phys, S_TICK, S_RESUME, S_DECW, S_RUN, S_THR, ARAM_BASE, HWS_BASE, GXS_BASE, GXS_SIZE } from './ppc.js';
import { Hardware } from './hw.js';
import { isRam } from './recomp.js';
import { Recompiler } from './recomp.js';

export class Runtime {
  constructor(opts = {}) {
    // shared memory lets several thread workers run the same guest (see threads.js)
    this.shared = !!(opts.shared || opts.memory);
    this.memory = opts.memory ?? new WebAssembly.Memory(this.shared ? { initial: MEM_PAGES, maximum: MEM_PAGES, shared: true } : { initial: MEM_PAGES });
    this.u8 = new Uint8Array(this.memory.buffer);
    this.dv = new DataView(this.memory.buffer);
    this.fns = new Map();
    this.textRanges = [];
    this.log = opts.log ?? (() => {});
    this.onUnimpl = opts.onUnimpl ?? ((pc, w) => { throw new Error(`unimplemented ${w.toString(16)} @${pc.toString(16)}`); });
    // time base: 40.5 MHz (bus clock / 4), counted from when the runtime was created
    this.nowAbs = () => (globalThis.performance?.timeOrigin ?? 0) + (globalThis.performance ?? Date).now();
    this.t0 = opts.t0 ?? this.nowAbs();
    this.timeBase = () => (this.nowAbs() - this.t0) * 40500;
    this.mftb = opts.mftb ?? ((spr) => { const t = this.timeBase(); return spr === 269 ? Math.floor(t / 4294967296) | 0 : (t % 4294967296) | 0; });
    this.sc = opts.sc ?? (() => {});
    this.stats = null;
    // guest RAM view for device DMA
    const ram = { read: (a, n) => this.u8.slice(phys(a), phys(a) + n), write: (a, b) => this.u8.set(b, phys(a)) };
    this.hw = opts.hw ?? new Hardware({ ram, aram: new Uint8Array(this.memory.buffer, ARAM_BASE, 0x1000000), gxmem: new Uint8Array(this.memory.buffer, GXS_BASE, GXS_SIZE) });
    this.tickEvery = opts.tickEvery ?? 0x40000000;
    this.onTick = opts.onTick ?? null;
    this.ticks = 0; this.hot = new Map();
    if (!opts.memory) this.dv.setInt32(STATE + S_TICK, this.tickEvery, true);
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
    this.ticks++; if (!this.lean) this.hot.set(pc, (this.hot.get(pc) ?? 0) + 1);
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
    this.hw.update(this.nowAbs());
    // decrementer (SPR 22): every mtdec (counted at S_DECW) arms it, even with interrupts off
    const decw = this.dv.getUint32(STATE + S_DECW, true);
    if (this.decShadow === undefined) { this.decShadow = decw; this.decDeadline = Infinity; }
    if (decw !== this.decShadow) { const dec = this.sprw(22); this.decShadow = decw; this.decDeadline = (dec & 0x80000000) ? Infinity : this.timeBase() + dec; this.decArms = (this.decArms ?? 0) + 1; }
    const msr = this.spr('MSR');
    if (!(msr & 0x8000)) return;                      // MSR[EE] off
    if (this.timeBase() >= this.decDeadline) { this.decDeadline = Infinity; this.sprw(22, 0xffffffff); return this.exception(0x900, pc); }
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
    // unwind (not just return): the rfi is often inside a callee such as OSLoadContext, whose caller must not continue
    for (let k = st.length - 1; k >= 0; k--) if (st[k].pc === target) {
      if (st.slice(k + 1).some((f) => f.kind === 'exc')) this.lossySwitches = (this.lossySwitches ?? 0) + 1;
      throw new Resume(st[k]);
    }
    // MMU on: a context load. Same thread -> continue at a resume site in our own stack; another
    // thread -> hand the CPU to that thread's worker (or start one) and sleep until we're loaded again.
    // (not while entering an interrupt handler: the vector's rfi into the handler is a jump, whatever context is current)
    const enteringHandler = st.length && st[st.length - 1].kind === 'exc';
    if (this.threads && !enteringHandler && (this.sprw(27) & 0x30) === 0x30 && this.threadSwitch(target, cur)) return;
    this.rfiJumps = (this.rfiJumps ?? 0) + 1;
    const frame = { pc: this.norm(this.spr('LR') & ~3), kind: 'jump' };
    st.push(frame);
    try { this.icall(target); }
    catch (e) { if (!(e instanceof Resume && e.frame === frame)) { st.splice(st.indexOf(frame)); throw e; } }
    st.splice(st.indexOf(frame));
  }

  // ---- threads (one worker per OS context, see threads.js) ----
  isEntry(a) { return this.fns.has(a) || (this.recomp?.entries.has(a) ?? false); }
  setResume(pc) { this.dv.setUint32(STATE + S_RESUME, pc >>> 0, true); }
  getResume() { return this.dv.getUint32(STATE + S_RESUME, true); }
  get ctrl() { return (this._ctrl ??= new Int32Array(this.memory.buffer, 0, 0x2000 / 4)); }
  ownerOf(ctx) { const c = this.ctrl; for (let k = 0; k < 60; k++) if (c[S_THR / 4 + 2 * k] === (ctx | 0)) return c[S_THR / 4 + 2 * k + 1]; return -1; }
  registerCtx(ctx, id = this.threads.id) {
    const c = this.ctrl;
    for (let k = 0; k < 60; k++) { const i = S_THR / 4 + 2 * k; if (c[i] === (ctx | 0) || c[i] === 0) { c[i] = ctx | 0; c[i + 1] = id; return; } }
  }
  waitTurn() { const c = this.ctrl, me = this.threads.id; let v; while ((v = Atomics.load(c, S_RUN / 4)) !== me) Atomics.wait(c, S_RUN / 4, v, 1000); }
  runWorker(id) { Atomics.store(this.ctrl, S_RUN / 4, id); Atomics.notify(this.ctrl, S_RUN / 4); }
  swlog(kind, ctx, target) {
    const h = (v) => (v >>> 0).toString(16);
    (this.switchLog ??= []).push(`w${this.threads?.id ?? 0} ${kind} ctx ${h(ctx)} → ${h(target)} (mine ${h(this.myCtx ?? 0)}, cur thread ${h(this.read32(0x800000e4))})`);
    if (this.switchLog.length > 40) this.switchLog.shift();
  }
  threadSwitch(target, ctx) {
    if (!this.myCtx) { this.myCtx = ctx; this.registerCtx(ctx); this.swlog('claim', ctx, target); return false; }  // first context this worker loads: it's ours
    if (ctx === this.myCtx) { const e = this.isEntry(target); this.swlog(e ? 'self-jump' : 'self-resume', ctx, target); if (e) return false; this.setResume(target); return true; }
    this.switches = (this.switches ?? 0) + 1;
    const owner = this.ownerOf(ctx);
    this.swlog(owner >= 0 ? 'handoff to w' + owner : 'spawn', ctx, target);
    if (owner >= 0) { this.setResume(target); this.saveShared(); this.runWorker(owner); }
    else { this.setResume(0); this.saveShared(); Atomics.store(this.ctrl, S_RUN / 4, -2); this.threads.spawn(ctx, target); }
    this.waitTurn();
    this.loadShared();                       // the thread that woke us set RESUME to our continuation
    return true;
  }
  // Hardware + run statistics travel with the CPU between thread workers.
  saveShared() {
    const st = this.lean ? { hw: this.hw.serialize(), rt: { lean: true, ticks: this.ticks, exc: [...(this.excByVec ?? [])], lossy: this.lossySwitches ?? 0,
      dec: [this.decShadow ?? null, this.decDeadline ?? null], switches: this.switches ?? 0, fragments: this.fragments ?? 0 } } : { hw: this.hw.serialize(), rt: {
      ticks: this.ticks, hot: [...this.hot], exc: [...(this.excByVec ?? [])], rfiJumps: this.rfiJumps ?? 0, rfiLog: this.rfiLog ?? [],
      callLog: this.callLog ?? [], lossy: this.lossySwitches ?? 0, dec: [this.decShadow ?? null, this.decDeadline ?? null],
      switches: this.switches ?? 0, switchLog: this.switchLog ?? [], fragments: this.fragments ?? 0, timeline: this.timeline ?? [], lastSnap: this.lastSnap ?? -1 } };
    const b = new TextEncoder().encode(JSON.stringify(st, (k, v) => v === Infinity ? 'Inf' : v));
    this.dv.setUint32(HWS_BASE, b.length, true); this.u8.set(b, HWS_BASE + 4);
  }
  loadShared() {
    const n = this.dv.getUint32(HWS_BASE, true); if (!n) return;
    const st = JSON.parse(new TextDecoder().decode(this.u8.slice(HWS_BASE + 4, HWS_BASE + 4 + n)), (k, v) => v === 'Inf' ? Infinity : v);
    this.hw.deserialize(st.hw); const r = st.rt;
    if (r.lean) {
      this.lean = true; this.ticks = r.ticks; this.excByVec = new Map(r.exc); this.lossySwitches = r.lossy; [this.decShadow, this.decDeadline] = r.dec;
      this.switches = r.switches; this.fragments = r.fragments;
      if (this.decShadow === null) { this.decShadow = undefined; this.decDeadline = undefined; }
      return;
    }
    this.ticks = r.ticks; this.hot = new Map(r.hot); this.excByVec = new Map(r.exc); this.rfiJumps = r.rfiJumps; this.rfiLog = r.rfiLog;
    this.callLog = r.callLog; this.lossySwitches = r.lossy; [this.decShadow, this.decDeadline] = r.dec; this.switches = r.switches; this.switchLog = r.switchLog ?? []; this.fragments = r.fragments; this.timeline = r.timeline; this.lastSnap = r.lastSnap;
    if (this.decShadow === null) { this.decShadow = undefined; this.decDeadline = undefined; }
  }
  // Thread workers instantiate the modules compiled by the coordinator, with their own table.
  attach(modules, list) {
    this.slotOf = new Map(list.map((e, k) => [e, k]));
    this.recomp = { entries: new Set(list) };
    this.table = new WebAssembly.Table({ element: 'anyfunc', initial: list.length + 16 });
    for (const { module, entries } of modules) {
      const inst = new WebAssembly.Instance(module, this.imports());
      for (const e of entries) this.fns.set(e, inst.exports['f_' + e.toString(16).padStart(8, '0')]);
    }
  }

  // Recompile every reachable function, in chunks of about `chunkInsns` instructions.
  // Each chunk is its own wasm module; all share one funcref table so they call each other directly.
  *compileSteps(extraEntries = [], chunkInsns = 120000) {
    const t0 = Date.now();
    const rc = new Recompiler((a) => this.read32(a), (a) => this.inText(a));
    rc.shared = this.shared; this.modules = [];
    if (this.dol) rc.entries.add(this.dol.entry);
    extraEntries.forEach((e) => rc.entries.add(e >>> 0));
    rc.scanCalls(this.textRanges);
    const list = [...rc.entries].sort((a, b) => a - b);
    const slotOf = new Map(list.map((e, k) => [e, k]));
    this.table = new WebAssembly.Table({ element: 'anyfunc', initial: list.length + 16 });
    this.slotOf = slotOf; this.recomp = rc; this.list = list;
    const textWords = this.textRanges.reduce((n, [lo, hi]) => n + (hi - lo) / 4, 0);
    const perChunk = Math.max(1, Math.round(chunkInsns / Math.max(1, textWords / list.length)));
    let wasmBytes = 0, translateMs = 0, compileMs = 0, modules = 0;
    for (let k = 0; k < list.length; k += perChunk) {
      const chunk = list.slice(k, k + perChunk);
      const a = Date.now();
      const bytes = rc.compileModule(chunk, { slotOf, size: this.table.length });
      const b = Date.now();
      const mod = yield bytes; // caller compiles (sync or async) and sends the Module back
      this.modules.push({ module: mod, entries: chunk });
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
      rc.shared = this.shared;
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
