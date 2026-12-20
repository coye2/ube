// Runtime: owns guest memory, compiles a DOL to wasm, resolves indirect calls.
// Works in Node and in a browser Worker (sync compile of fragments needs a Worker in browsers).
import { parseDol, loadDol, RAM_MASK, STATE, S, MEM_PAGES } from './ppc.js';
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
    this.mftb = opts.mftb ?? (() => 0);
    this.sc = opts.sc ?? (() => {});
    this.stats = null;
  }
  read32(a) { return this.dv.getUint32(a & RAM_MASK); }
  inText(a) { return this.textRanges.some(([lo, hi]) => a >= lo && a < hi); }

  loadDolBytes(bytes) {
    this.dol = parseDol(bytes);
    loadDol(this.dol, bytes, this.u8);
    this.textRanges = this.dol.sections.filter((s) => s.text).map((s) => [s.addr >>> 0, (s.addr + s.size) >>> 0]);
    return this.dol;
  }
  // Raw code at an address (for tests).
  loadRaw(addr, words) {
    words.forEach((w, k) => this.dv.setUint32((addr + 4 * k) & RAM_MASK, w >>> 0));
    this.textRanges.push([addr >>> 0, (addr + 4 * words.length) >>> 0]);
  }

  imports() {
    return { env: {
      mem: this.memory,
      icall: (addr) => this.icall(addr >>> 0),
      unimpl: (pc, w) => this.onUnimpl(pc >>> 0, w >>> 0),
      mftb: (which) => this.mftb(which),
      sc: () => this.sc(this),
    } };
  }

  // Recompile every reachable function in one module.
  compileAll(extraEntries = []) {
    const t0 = Date.now();
    const rc = new Recompiler((a) => this.read32(a), (a) => this.inText(a));
    if (this.dol) rc.entries.add(this.dol.entry);
    extraEntries.forEach((e) => rc.entries.add(e >>> 0));
    rc.scanCalls(this.textRanges);
    const list = [...rc.entries].sort((a, b) => a - b);
    const bytes = rc.compileModule(list);
    const t1 = Date.now();
    const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), this.imports());
    for (const e of list) this.fns.set(e, inst.exports['f_' + e.toString(16).padStart(8, '0')]);
    this.recomp = rc;
    this.stats = { ...rc.stats, wasmBytes: bytes.length, translateMs: t1 - t0, wasmCompileMs: Date.now() - t1 };
    return this.stats;
  }

  // Indirect call to an address with no compiled entry: compile a fragment on demand.
  icall(addr) {
    let f = this.fns.get(addr);
    if (!f) {
      if (!this.inText(addr)) return this.onUnimpl(addr, 0);
      const rc = new Recompiler((a) => this.read32(a), (a) => this.inText(a));
      if (this.recomp) for (const e of this.recomp.entries) rc.entries.add(e);
      rc.entries.add(addr);
      const bytes = rc.compileModule([addr]);
      const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), this.imports());
      f = inst.exports['f_' + addr.toString(16).padStart(8, '0')];
      this.fns.set(addr, f);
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
