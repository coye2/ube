// Tiny PowerPC assembler with labels, for building test programs.
export class Asm {
  constructor(base) { this.base = base >>> 0; this.items = []; this.labels = {}; }
  get pc() { return this.base + this.items.length * 4; }
  label(n) { this.labels[n] = this.pc; return this; }
  w(x) { this.items.push(x); return this; }
  addr(n) { const l = this.labels[n]; if (l === undefined) throw new Error('label ' + n); return l; }
  words() { return this.items.map((it, k) => (typeof it === 'function' ? it(this.base + 4 * k) : it) >>> 0); }

  D(op, d, a, imm) { return this.w(((op << 26) | (d << 21) | (a << 16) | (imm & 0xffff)) >>> 0); }
  X(xo, s, a, b, rc = 0) { return this.w(((31 << 26) | (s << 21) | (a << 16) | (b << 11) | (xo << 1) | rc) >>> 0); }
  M(op, s, a, sh, mb, me, rc = 0) { return this.w(((op << 26) | (s << 21) | (a << 16) | (sh << 11) | (mb << 6) | (me << 1) | rc) >>> 0); }
  XL(xo, d, a, b, lk = 0) { return this.w(((19 << 26) | (d << 21) | (a << 16) | (b << 11) | (xo << 1) | lk) >>> 0); }

  li(d, v) { return this.D(14, d, 0, v); }
  lis(d, v) { return this.D(15, d, 0, v); }
  addi(d, a, v) { return this.D(14, d, a, v); }
  mr(d, s) { return this.X(444, s, d, s); }
  // load a full 32-bit constant
  li32(d, v) { return this.lis(d, (v >>> 16) & 0xffff).D(24, d, d, v & 0xffff); }
  mtlr(s) { return this.X(467, s, 8, 0); }
  mflr(d) { return this.X(339, d, 8, 0); }
  mtctr(s) { return this.X(467, s, 9, 0); }
  cmpwi(crf, a, v) { return this.D(11, crf << 2, a, v); }
  cmpw(crf, a, b) { return this.X(0, crf << 2, a, b); }
  rlwinm(a, s, sh, mb, me, rc = 0) { return this.M(21, s, a, sh, mb, me, rc); }
  blr() { return this.XL(16, 20, 0, 0); }
  bctr() { return this.XL(528, 20, 0, 0); }
  bctrl() { return this.XL(528, 20, 0, 0, 1); }
  b(l, lk = 0) { return this.w((pc) => (18 << 26) | ((this.addr(l) - pc) & 0x03fffffc) | lk); }
  bl(l) { return this.b(l, 1); }
  bc(bo, bi, l) { return this.w((pc) => (16 << 26) | (bo << 21) | (bi << 16) | ((this.addr(l) - pc) & 0xfffc)); }
  beq(crf, l) { return this.bc(12, crf * 4 + 2, l); }
  bne(crf, l) { return this.bc(4, crf * 4 + 2, l); }
  blt(crf, l) { return this.bc(12, crf * 4, l); }
  bge(crf, l) { return this.bc(4, crf * 4, l); }
  bgt(crf, l) { return this.bc(12, crf * 4 + 1, l); }
  ble(crf, l) { return this.bc(4, crf * 4 + 1, l); }
  bdnz(l) { return this.bc(16, 0, l); }
  lwz(d, off, a) { return this.D(32, d, a, off); }
  stw(s, off, a) { return this.D(36, s, a, off); }
  stwu(s, off, a) { return this.D(37, s, a, off); }
  lbz(d, off, a) { return this.D(34, d, a, off); }
  stb(s, off, a) { return this.D(38, s, a, off); }
  lhz(d, off, a) { return this.D(40, d, a, off); }
  lha(d, off, a) { return this.D(42, d, a, off); }
  sth(s, off, a) { return this.D(44, s, a, off); }
  add(d, a, b) { return this.X(266, d, a, b); }
  subf(d, a, b) { return this.X(40, d, a, b); }
  mullw(d, a, b) { return this.X(235, d, a, b); }
  addc(d, a, b) { return this.X(10, d, a, b); }
  adde(d, a, b) { return this.X(138, d, a, b); }
  word(v) { return this.w(v >>> 0); }
  wordLabel(l) { return this.w(() => this.addr(l)); }
}
