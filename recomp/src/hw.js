// GameCube hardware registers (0xCC000000...). v0: a logging register file with a few
// behaviours games poll for at boot. Each block gets real behaviour as the boot probe shows
// what Wind Waker waits on.
export const BLOCKS = [
  [0xcc000000, 0x1000, 'CP (command processor)'], [0xcc001000, 0x1000, 'PE (pixel engine)'],
  [0xcc002000, 0x1000, 'VI (video)'], [0xcc003000, 0x1000, 'PI (interrupts)'], [0xcc004000, 0x1000, 'MI (memory)'],
  [0xcc005000, 0x1000, 'DSP / ARAM'], [0xcc006000, 0x400, 'DI (disc)'], [0xcc006400, 0x400, 'SI (controllers)'],
  [0xcc006800, 0x400, 'EXI (memory card, RTC)'], [0xcc006c00, 0x400, 'AI (audio)'], [0xcc008000, 0x1000, 'GX FIFO (graphics commands)'],
];
export const blockName = (a) => (BLOCKS.find(([b, n]) => a >= b && a < b + n) ?? [0, 0, 'unknown'])[2];

export class Hardware {
  constructor() {
    this.regs = new Map();          // aligned 32-bit address -> value
    this.log = new Map();           // "R 0xcc002000" -> count
    this.fifoBytes = 0;
    this.viLine = 0;
  }
  note(kind, a) { const k = kind + ' ' + (a >>> 0).toString(16); this.log.set(k, (this.log.get(k) ?? 0) + 1); }
  word(a) { return this.regs.get(a & ~3) ?? 0; }
  read(a, size) {
    a >>>= 0;
    if (a >= 0xcc008000 && a < 0xcc009000) return 0;
    this.note('R', a);
    let w = this.word(a);
    if ((a & ~3) === 0xcc00202c) { this.viLine = (this.viLine + 1) % 525; w = (this.viLine & 0x7ff) << 16 | (this.viLine & 0x7ff); } // VI current line
    if ((a & ~3) === 0xcc00302c) w = 0x245010b1; // PI console revision (retail, GC rev C)
    return extract(w, a, size);
  }
  write(a, size, v) {
    a >>>= 0;
    if (a >= 0xcc008000 && a < 0xcc009000) { this.fifoBytes += size; return; } // GX FIFO: count for now
    this.note('W', a);
    this.regs.set(a & ~3, insert(this.word(a), a, size, v));
  }
  summary(limit = 12) {
    const byBlock = new Map();
    for (const [k, n] of this.log) { const b = blockName(parseInt(k.slice(2), 16)); byBlock.set(b, (byBlock.get(b) ?? 0) + n); }
    return {
      blocks: [...byBlock].sort((x, y) => y[1] - x[1]),
      top: [...this.log].sort((x, y) => y[1] - x[1]).slice(0, limit),
      fifoBytes: this.fifoBytes,
    };
  }
}
// sub-word access within a big-endian 32-bit register
function extract(w, a, size) {
  if (size === 4) return w >>> 0;
  const sh = size === 2 ? (2 - (a & 2)) * 8 : (3 - (a & 3)) * 8;
  return (w >>> sh) & (size === 2 ? 0xffff : 0xff);
}
function insert(w, a, size, v) {
  if (size === 4) return v >>> 0;
  const sh = size === 2 ? (2 - (a & 2)) * 8 : (3 - (a & 3)) * 8, m = (size === 2 ? 0xffff : 0xff) << sh;
  return ((w & ~m) | ((v << sh) & m)) >>> 0;
}
