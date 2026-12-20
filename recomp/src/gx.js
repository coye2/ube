// Minimal GX command processor: follows the graphics FIFO byte stream so the pixel engine can
// signal draw-done / tokens (GXDrawDone, GXSetDrawSync wait on these). Drawing is skipped for now;
// the parser tracks vertex descriptors/formats so primitive lengths are known and the stream stays in sync.

const COMP = [1, 1, 2, 2, 4, 0, 0, 0];      // u8 s8 u16 s16 f32
const COLOR = [2, 3, 4, 2, 3, 4, 0, 0];     // 565 888 888x 4444 6666 8888

export class GX {
  constructor() {
    this.cp = new Array(0x100).fill(0);
    this.q = []; this.skip = 0;
    this.stats = { bytes: 0, draws: 0, vertices: 0, bp: 0, cp: 0, xf: 0, lists: 0, drawDone: 0, tokens: 0, bad: 0, badOps: [] };
    this.onBP = null;            // (reg, value) => void
  }
  serialize() { return { cp: this.cp, q: this.q, skip: this.skip, stats: this.stats }; }
  deserialize(o) { if (!o) return; this.cp = o.cp; this.q = o.q; this.skip = o.skip; this.stats = o.stats; }

  push(size, v) {
    this.stats.bytes += size;
    for (let i = size - 1; i >= 0; i--) {
      const b = (v >>> (i * 8)) & 0xff;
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
      this.stats.xf++; q.length = 0; return;
    }
    if (op === 0x20 || op === 0x28 || op === 0x30 || op === 0x38) { if (q.length < 5) return; q.length = 0; return; }
    if (op === 0x40) {
      if (q.length < 9) return;
      const addr = u32(1), size = u32(5); q.length = 0;
      if (!inList && this.readMem && size > 0 && size < 0x400000) this.list(this.readMem(addr, size));
      return;
    }
    if (op === 0x61) { if (q.length < 5) return; const v = u32(1); this.stats.bp++; q.length = 0; this.onBP?.(v >>> 24, v & 0xffffff); return; }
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
