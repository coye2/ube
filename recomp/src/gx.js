// Minimal GX command processor: follows the graphics FIFO byte stream so the pixel engine can
// signal draw-done / tokens (GXDrawDone, GXSetDrawSync wait on these). Drawing is skipped for now;
// the parser tracks vertex descriptors/formats so primitive lengths are known and the stream stays in sync.

const COMP = [1, 1, 2, 2, 4, 0, 0, 0];      // u8 s8 u16 s16 f32
const COLOR = [2, 3, 4, 2, 3, 4, 0, 0];     // 565 888 888x 4444 6666 8888

export class GX {
  // gxmem (optional): shared bytes laid out as cp[256] u32 @0, bp[256] @0x400, xf[0x1100] @0x800, snapshot of those @0x5000,
  // capture header @0xA000 (state 0 off/1 armed/2 recording/3 done, length, frames to skip, frames seen), FIFO bytes @0xA010.
  constructor(gxmem = null) {
    const m = gxmem ?? new Uint8Array(0xA010 + 0x10000);
    this.shared = !!gxmem; this.mem = m;
    this.cp = new Uint32Array(m.buffer, m.byteOffset, 256);
    this.bp = new Uint32Array(m.buffer, m.byteOffset + 0x400, 256);
    this.xf = new Uint32Array(m.buffer, m.byteOffset + 0x800, 0x1100);
    this.cap = new Int32Array(m.buffer, m.byteOffset + 0xA000, 4);
    this.capMax = Math.min(m.byteLength, 0x220000) - 0xA010;
    // live frames for the on-screen renderer @0x220000: header Int32 [state 0 idle/1 recording/2 ready (renderer busy), length, seq, enabled],
    // snapshot of cp/bp/xf at the frame's start @+0x10, FIFO bytes @+0x5000
    // finished frame for the renderer @0x440000: Int32 [ready, length], snapshot @+0x10, bytes @+0x5000 (recording never waits for the renderer)
    this.liveOk = m.byteLength >= 0x660000;
    this.live = this.liveOk ? new Int32Array(m.buffer, m.byteOffset + 0x220000, 4) : new Int32Array(4);
    this.ready = this.liveOk ? new Int32Array(m.buffer, m.byteOffset + 0x440000, 2) : new Int32Array(2);
    this.liveMax = 0x220000 - 0x5000;
    this.q = []; this.skip = 0;
    this.stats = { bytes: 0, draws: 0, vertices: 0, bp: 0, cp: 0, xf: 0, lists: 0, drawDone: 0, tokens: 0, bad: 0, badOps: [] };
    this.onBP = null;            // (reg, value) => void
  }
  serialize() { return { q: this.q, skip: this.skip, stats: this.stats }; }   // registers live in (shared) memory
  deserialize(o) { if (!o) return; this.q = o.q; this.skip = o.skip; this.stats = o.stats; }
  // BP writes go through the mask set by register 0xFE, which then resets (as on hardware)
  bpWrite(reg, v) {
    if (reg === 0xfe) { this.bp[0xfe] = v | 0x1000000; return; }
    const m = (this.bp[0xfe] & 0x1000000) ? this.bp[0xfe] & 0xffffff : 0xffffff;
    this.bp[reg] = (this.bp[reg] & ~m) | (v & m); this.bp[0xfe] = 0;
  }
  armCapture(skipFrames) { this.cap[0] = 1; this.cap[1] = 0; this.cap[2] = skipFrames; this.cap[3] = 0; }
  frameDone() {
    const L = this.live;
    if (this.liveOk && L[3]) {                         // on-screen renderer: publish the finished frame, record the next one
      const R = this.ready;
      if (L[0] === 1 && Atomics.load(R, 0) === 0) {    // hand the finished frame over (if the renderer took the last one)
        this.mem.copyWithin(0x440010, 0x220010, 0x220010 + 0x4c00);
        this.mem.copyWithin(0x445000, 0x225000, 0x225000 + L[1]);
        R[1] = L[1]; Atomics.store(R, 0, 1); Atomics.add(L, 2, 1); Atomics.notify(L, 2);
      }
      this.mem.copyWithin(0x220010, 0, 0x4c00); L[1] = 0; L[0] = 1;   // record the next frame right away
    }
    const c = this.cap; if (c[0] === 0 || c[0] === 3) return;
    c[3]++;
    if (c[0] === 1 && c[3] >= c[2]) { this.mem.copyWithin(0x5000, 0, 0x4c00); c[0] = 2; c[1] = 0; }
    else if (c[0] === 2) c[0] = 3;
  }
  captured() { return this.cap[0] === 3 ? { fifo: this.mem.slice(0xA010, 0xA010 + this.cap[1]), state: this.mem.slice(0x5000, 0x5000 + 0x4c00) } : null; }

  push(size, v) {
    this.stats.bytes += size;
    const c = this.cap;
    for (let i = size - 1; i >= 0; i--) {
      const b = (v >>> (i * 8)) & 0xff;
      if (c[0] === 2) { if (c[1] < this.capMax) this.mem[0xA010 + c[1]++] = b; else c[0] = 3; }
      const L = this.live; if (L[0] === 1) { if (L[1] < this.liveMax) this.mem[0x225000 + L[1]++] = b; else L[0] = 0; }
      if (this.skip > 0) { this.skip--; continue; }
      this.q.push(b);
      this.step(this.q, false);
    }
  }
  // run a display list from memory (bytes: Uint8Array)
  list(bytes) {
    this.stats.lists++;
    const q = [], save = this.skip; this.skip = 0;
    for (const b of bytes) { if (this.skip > 0) { this.skip--; continue; } q.push(b); this.step(q, true); }
    this.skip = save;
  }

  vertexSize(fmt) {
    const lo = this.cp[0x50], hi = this.cp[0x60];
    const A = this.cp[0x70 + fmt], B = this.cp[0x80 + fmt], C = this.cp[0x90 + fmt];
    const idx = (t) => (t === 2 ? 1 : t === 3 ? 2 : 0);
    let n = 0;
    for (let k = 0; k < 9; k++) if ((lo >>> k) & 1) n++;               // position/texture matrix indices
    const pos = (lo >>> 9) & 3, nrm = (lo >>> 11) & 3, c0 = (lo >>> 13) & 3, c1 = (lo >>> 15) & 3;
    if (pos === 1) n += ((A & 1) ? 3 : 2) * COMP[(A >>> 1) & 7]; else n += idx(pos);
    if (nrm) {
      const nbt = (A >>> 9) & 1, three = (A >>> 31) & 1;
      if (nrm === 1) n += (nbt ? 9 : 3) * COMP[(A >>> 10) & 7];
      else n += idx(nrm) * (nbt && three ? 3 : 1);
    }
    if (c0 === 1) n += COLOR[(A >>> 14) & 7]; else n += idx(c0);
    if (c1 === 1) n += COLOR[(A >>> 18) & 7]; else n += idx(c1);
    const tex = [
      [(A >>> 21) & 1, (A >>> 22) & 7], [B & 1, (B >>> 1) & 7], [(B >>> 9) & 1, (B >>> 10) & 7], [(B >>> 18) & 1, (B >>> 19) & 7],
      [(B >>> 27) & 1, (B >>> 28) & 7], [(C >>> 5) & 1, (C >>> 6) & 7], [(C >>> 14) & 1, (C >>> 15) & 7], [(C >>> 23) & 1, (C >>> 24) & 7],
    ];
    for (let t = 0; t < 8; t++) {
      const d = (hi >>> (2 * t)) & 3;
      if (d === 1) n += (tex[t][0] ? 2 : 1) * COMP[tex[t][1]]; else n += idx(d);
    }
    return n;
  }

  // q holds the bytes of one (possibly incomplete) command; execute and clear it once complete
  step(q, inList) {
    const op = q[0], u32 = (i) => ((q[i] << 24) | (q[i + 1] << 16) | (q[i + 2] << 8) | q[i + 3]) >>> 0;
    if (op === 0x00 || op === 0x44 || op === 0x48) { q.length = 0; return; }        // NOP, invalidate vertex cache, inval texture
    if (op === 0x08) { if (q.length < 6) return; this.cp[q[1]] = u32(2); this.stats.cp++; q.length = 0; return; }
    if (op === 0x10) {
      if (q.length < 5) return;
      const cnt = (((q[1] << 8) | q[2]) & 0xffff) + 1;
      if (q.length < 5 + 4 * cnt) return;
      const addr = (q[3] << 8) | q[4];
      for (let k = 0; k < cnt; k++) if (addr + k < 0x1100) this.xf[addr + k] = u32(5 + 4 * k);
      this.stats.xf++; q.length = 0; return;
    }
    if (op === 0x20 || op === 0x28 || op === 0x30 || op === 0x38) { if (q.length < 5) return; q.length = 0; return; }
    if (op === 0x40) {
      if (q.length < 9) return;
      const addr = u32(1), size = u32(5); q.length = 0;
      if (!inList && this.readMem && size > 0 && size < 0x400000) this.list(this.readMem(addr, size));
      return;
    }
    if (op === 0x61) { if (q.length < 5) return; const v = u32(1); this.stats.bp++; q.length = 0; this.bpWrite(v >>> 24, v & 0xffffff); this.onBP?.(v >>> 24, v & 0xffffff); if ((v >>> 24) === 0x52 && (v & 0x4000)) { this.stats.xfbCopies = (this.stats.xfbCopies ?? 0) + 1; this.frameDone(); } return; }   // a frame = EFB->XFB copy to the next
    if (op >= 0x80 && op < 0xc0) {
      if (q.length < 3) return;
      const count = (q[1] << 8) | q[2], vs = this.vertexSize(op & 7);
      this.stats.draws++; this.stats.vertices += count; q.length = 0;
      this.skip = count * vs;
      return;
    }
    // unknown opcode: drop the byte and resync on the next one
    this.stats.bad++; if (this.stats.badOps.length < 16) this.stats.badOps.push(op.toString(16));
    q.length = 0;
  }
}
