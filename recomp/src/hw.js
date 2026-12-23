// GameCube hardware registers (0xCC000000...). Working models of the devices the OS touches at
// boot (EXI clock/settings memory, DI disc drive, ARAM DMA, DSP startup handshake); everything
// else is a logging register file. Transfers complete instantly and raise their interrupt cause
// in PI; actually delivering interrupts comes with the thread/interrupt stage.
export const BLOCKS = [
  [0xcc000000, 0x1000, 'CP (command processor)'], [0xcc001000, 0x1000, 'PE (pixel engine)'],
  [0xcc002000, 0x1000, 'VI (video)'], [0xcc003000, 0x1000, 'PI (interrupts)'], [0xcc004000, 0x1000, 'MI (memory)'],
  [0xcc005000, 0x1000, 'DSP / ARAM'], [0xcc006000, 0x400, 'DI (disc)'], [0xcc006400, 0x400, 'SI (controllers)'],
  [0xcc006800, 0x400, 'EXI (memory card, RTC)'], [0xcc006c00, 0x400, 'AI (audio)'], [0xcc008000, 0x1000, 'GX FIFO (graphics commands)'],
];
export const blockName = (a) => (BLOCKS.find(([b, n]) => a >= b && a < b + n) ?? [0, 0, 'unknown'])[2];
export const INT = { DI: 0x4, SI: 0x8, EXI: 0x10, AI: 0x20, DSP: 0x40, VI: 0x100, PE_TOKEN: 0x200, PE_FINISH: 0x400 }; // PI interrupt cause bits

import { AudioDSP } from './audio.js';
import { GX } from './gx.js';

export class Hardware {
  // ram: { read(addr, n) -> Uint8Array copy, write(addr, bytes) } over guest memory
  // disc: { readSync(offset, length) -> Uint8Array } or null
  constructor({ ram = null, disc = null, aram = null, gxmem = null, now = () => Date.now() } = {}) {
    this.regs = new Map(); this.log = new Map(); this.events = [];
    this.fifoBytes = 0; this.viLine = 0;
    this.ram = ram; this.disc = disc; this.now = now;
    this.exi = [0, 1, 2].map(() => ({ dev: -1, cursor: 0, cmd: 0 }));
    this.sram = defaultSram();
    this.aram = aram; // 16 MiB, normally a view into guest linear memory (shared between thread workers)
    this.dspMail = 0; this.dspMailFull = false;
    this.dsp = { state: 'rom', q: [], prev: 0, need: -1, cmd: [], frames: 0 }; // high-level model of the JAudio (Zelda) DSP ucode
    this.console = ''; this.diLog = []; this.dspLog = [];
    this.peIsr = 0; this.peToken = 0;
    this.ai = { base: 0, start: 0, playing: false, fired: false };
    this.gx = new GX(gxmem); this.wireGX();
    this.audio = new AudioDSP(this.gx.mem, this.aram ?? new Uint8Array(0x1000000));
  }
  wireGX() {
    this.gx.readMem = (a, n) => (this.ram ? this.ram.read(0x80000000 | (a & 0x01ffffff), n) : new Uint8Array(0));
    this.gx.onBP = (reg, v) => {
      if (reg === 0x45) { this.peIsr |= 8; this.gx.stats.drawDone++; }                         // PE_DONE: draw done -> finish interrupt
      else if (reg === 0x47) { this.peToken = v & 0xffff; this.peIsr |= 4; this.gx.stats.tokens++; } // PE_TOKEN_INT
      else if (reg === 0x48) this.peToken = v & 0xffff;                                          // PE_TOKEN
    };
  }
  event(msg) { if (!this.lean && this.events.length < 40) this.events.push(msg); }
  note(kind, a) { if (this.lean) return; const k = kind + ' ' + (a >>> 0).toString(16); this.log.set(k, (this.log.get(k) ?? 0) + 1); }
  word(a) { return this.regs.get((a & ~3) >>> 0) ?? 0; }
  setWord(a, v) { this.regs.set((a & ~3) >>> 0, v >>> 0); }
  raise(bit) {} // causes are derived from device status bits

  read(a, size) {
    a >>>= 0;
    if (a >= 0xcc008000 && a < 0xcc009000) return 0;
    this.note('R', a);
    const r = (a & ~3) >>> 0;
    let w = this.word(a);
    if (r === 0xcc001008) w = (w & 0xffff0000) | (this.peIsr & 0xffff);   // PE interrupt status/control (0x100a)
    else if (r === 0xcc00100c) w = (w & 0xffff0000) | (this.peToken & 0xffff); // PE token (0x100e)
    else if (r === 0xcc000000) w = (w & 0xffff) | (0x000c << 16);            // CP status: read + command idle
    else if (r === 0xcc006c08) w = this.aiCount();                              // AISCNT: samples played
    if (r === 0xcc00202c) { this.viLine = (this.viLine + 1) % 525; w = ((this.viLine & 0x7ff) << 16) | (this.viLine & 0x7ff); }
    else if (r === 0xcc00302c) w = 0x245010b1;                      // PI console revision (retail)
    else if (r === 0xcc003000) w = this.cause();
    else if (r === 0xcc005014) w |= 1;                               // AR_MODE (0x5016) bit 0: ARAM controller ready
    else if (r === 0xcc005004) w = this.dspMailFull ? this.dspMail : 0; // DSP->CPU mailbox (hi|lo)
    else if (r === 0xcc005000) w = 0;                                // CPU->DSP mailbox: DSP always ready
    if (r === 0xcc006404) { const sr = this.word(0xcc006438); this.setWord(0xcc006438, sr & ~0x20000000); this.siRdstUpdate(); } // reading port 1's input clears RDST0
    const v = extract(w, a, size);
    if (r === 0xcc005004 && (size === 4 || (size === 2 && (a & 2)))) { if (this.audio.hdr) { if ((this.dspMail >>> 16) === 0xf355) this.audio.hdr[6]++; this.audio.hdr[7] = this.dsp.q.length; } this.dspMailFull = false; this.dspNext(); } // reading the low half pops the mail
    return v;
  }

  write(a, size, v) {
    a >>>= 0;
    if (a >= 0xcc008000 && a < 0xcc009000) { this.fifoBytes += size; this.gx.push(size, v); return; }
    this.note('W', a);
    const r = (a & ~3) >>> 0, old = this.word(a);
    let nw = insert(old, a, size, v);
    if (r === 0xcc003000) nw = 0; // cause is derived from device status (see cause())
    if (r === 0xcc005000 && (size === 4 || (a & 2))) { const m = (size === 4 ? nw : ((old & 0xffff0000) | (v & 0xffff))) >>> 0; if (!this.lean && this.dspLog.length < 80) this.dspLog.push(m); this.dspRecv(m); } // CPU -> DSP mail
    this.setWord(a, nw);
    if (r === 0xcc006c00) this.aiCrWrite(nw, old);
    if (r === 0xcc005034 && (size === 4 || (a & 2))) this.aiDmaCtrl(nw, old);
    if (r === 0xcc001008 && (size === 4 || (a & 2))) { const c = nw & 0xffff; this.peIsr = (c & 3) | (this.peIsr & 0xc & ~c); } // enables; status bits write-1-to-clear
    if (r >= 0xcc006800 && r < 0xcc00683c) this.exiWrite(r, nw, old);
    else if (r === 0xcc00601c) this.diWrite(nw);
    else if (r === 0xcc006000) { this.diTrace(0xac000000 | (nw & 0xffff), old, this.word(0xcc003004)); this.setWord(r, (old & ~(nw & 0x54)) | (nw & 0x2a)); } // DISR: ack (w1c) interrupt bits, keep masks
    else if (r === 0xcc005008) this.dspCrWrite(a, size, v, old);
    else if (r === 0xcc005028 && (size === 4 || (a & 2))) this.aramDma(nw);
    else if (r === 0xcc006434) this.siComcsr(nw, old);
    else if (r === 0xcc006438) this.setWord(r, old & ~(nw & 0x0f0f0f0f));            // SISR error bits are write-1-to-clear // starts on the low-half write (the SDK writes 0x5028 then 0x502A)
  }

  // ---- SI: controller port 1 has a standard controller (state from the page, shared memory GXS_PAD); ports 2-4 are empty ----
  pad() {
    const g = this.gx.mem, P = g.byteLength > 0x9f20 ? new Int32Array(g.buffer, g.byteOffset + 0x9f00, 7) : null;
    return P ? { b: P[0] & 0x1f7f, sx: P[1] || 0x80, sy: P[2] || 0x80, cx: P[3] || 0x80, cy: P[4] || 0x80, l: P[5], r: P[6] } : { b: 0, sx: 0x80, sy: 0x80, cx: 0x80, cy: 0x80, l: 0, r: 0 };
  }
  siComcsr(nw, old) {
    let v = (nw & ~0x80000000) | (old & 0x80000000 & ~nw);           // TCINT write-1-to-clear
    if (nw & 1) {                                                       // TSTART: command bytes in the I/O buffer at 0x6480
      const ch = (nw >>> 1) & 3, inLen = ((nw >>> 8) & 0x7f) || 128;
      const io = (k) => (this.word(0xcc006480 + (k & ~3)) >>> (24 - 8 * (k & 3))) & 0xff;
      const cmd = io(0), p = this.pad(), out = [];
      if (ch === 0) {
        if (cmd === 0x00 || cmd === 0xff) out.push(0x09, 0x00, 0x00);  // ID: standard controller
        else if (cmd === 0x41 || cmd === 0x42) out.push(0x00, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00, 0x00, 0x00, 0x00); // origin / calibrate
        else if (cmd === 0x40) { const w = this.siPoll(p); for (const x of w) for (let k = 0; k < 4; k++) out.push((x >>> (24 - 8 * k)) & 0xff); }
      }
      if (out.length) {
        for (let k = 0; k < Math.min(inLen, 128); k += 4) {
          let wv = 0; for (let j = 0; j < 4; j++) wv |= (out[k + j] ?? 0) << (24 - 8 * j);
          this.setWord(0xcc006480 + k, wv >>> 0);
        }
        v &= ~0x08000000;                                               // no COMERR
      } else {
        v |= 0x08000000;                                                // COMERR: nobody answered
        this.setWord(0xcc006438, this.word(0xcc006438) | (0x08000000 >>> (8 * ch))); // NOREPn
      }
      v = (v & ~1) | 0x80000000;                                        // transfer done: TCINT
    }
    this.setWord(0xcc006434, v >>> 0);
    this.siRdstUpdate();
  }
  // Response to polling command 0x40 (analog mode 3): buttons | 0x80 ("origin"), stick X/Y, C-stick X/Y, L, R
  siPoll(p) { return [(((p.b | 0x80) << 16) | (p.sx << 8) | p.sy) >>> 0, ((p.cx << 24) | (p.cy << 16) | (p.l << 8) | p.r) >>> 0]; }
  siVblank() {
    const poll = this.word(0xcc006430);
    if (!(poll & 0x80)) return;                                         // EN0: polling port 1
    const [hi, lo] = this.siPoll(this.pad());
    this.setWord(0xcc006404, hi); this.setWord(0xcc006408, lo);
    this.setWord(0xcc006438, this.word(0xcc006438) | 0x20000000);       // RDST0
    for (let ch = 1; ch < 4; ch++) if (poll & (0x80 >>> ch)) this.setWord(0xcc006438, this.word(0xcc006438) | (0x08000000 >>> (8 * ch))); // NOREP
    this.siRdstUpdate();
  }
  siRdstUpdate() {                                                      // COMCSR RDSTINT mirrors any channel's RDST
    const sr = this.word(0xcc006438), cs = this.word(0xcc006434);
    this.setWord(0xcc006434, ((cs & ~0x20000000) | (sr & 0x20202020 ? 0x20000000 : 0)) >>> 0);
  }

  // ---- EXI: channel c at 0xCC006800 + c*0x14: CSR, MAR, LENGTH, CR, DATA ----
  exiWrite(r, nw, old) {
    const c = Math.floor((r - 0xcc006800) / 0x14), base = 0xcc006800 + c * 0x14, reg = r - base;
    const ch = this.exi[c];
    if (reg === 0) { // CSR: chip select bits 7-9; TCINT/EXIINT/EXTINT are write-1-to-clear
      const clr = nw & 0x80a, cs = (nw >>> 7) & 7;
      const dev = cs & 1 ? 0 : cs & 2 ? 1 : cs & 4 ? 2 : -1;
      let extra = 0;
      if (dev !== ch.dev) { if (c === 0 && ch.dev === 0) extra = this.cardDeselect(ch); ch.dev = dev; ch.cursor = 0; ch.cmd = 0; }
      const ext = c === 0 && this.card() ? 0x1000 : 0;   // EXT: memory card in slot A
      this.setWord(r, (nw & ~0x80a & ~0x1000) | (old & 0x80a & ~clr) | ext | extra);
    } else if (reg === 0xc && (nw & 1)) { // CR TSTART
      const dma = nw & 2, rw = (nw >>> 2) & 3, len = ((nw >>> 4) & 3) + 1;
      if (dma) {
        const mar = this.word(base + 4) & 0x03ffffe0, n = this.word(base + 8);
        if (rw === 0 && this.ram) this.ram.write(0x80000000 | mar, this.exiBytes(c, n, null));
        else if (rw === 1 && this.ram) this.exiBytes(c, n, this.ram.read(0x80000000 | mar, n));
      } else {
        const data = this.word(base + 0x10), out = new Uint8Array(len);
        for (let k = 0; k < len; k++) out[k] = (data >>> (24 - 8 * k)) & 0xff;
        const got = this.exiBytes(c, len, rw === 1 ? out : null, rw === 2 ? out : null);
        if (rw !== 1) { let d = 0; for (let k = 0; k < len; k++) d |= got[k] << (24 - 8 * k); this.setWord(base + 0x10, d >>> 0); }
      }
      this.setWord(r, nw & ~1);                                   // transfer done
      this.setWord(base, this.word(base) | 0x8);                  // TCINT
      this.raise(INT.EXI);
    }
  }
  // Move n bytes with the selected device. write: bytes from CPU (or null), returns bytes to CPU.
  exiBytes(c, n, write, both = null) {
    const ch = this.exi[c], out = new Uint8Array(n), src = write ?? both;
    for (let k = 0; k < n; k++) {
      const inb = src ? src[k] : 0;
      if (c === 0 && ch.dev === 1) out[k] = this.iplByte(ch, inb);
      else if (c === 0 && ch.dev === 0 && this.card()) out[k] = this.cardByte(ch, inb);
      else out[k] = 0; // nothing attached (memory cards, broadband adapter, mic)
    }
    return out;
  }
  // ---- Memory card in slot A (EXI channel 0, device 0): 4 Mbit (59 blocks), image in shared memory, saved by the page ----
  card() {
    const g = this.gx.mem;
    if (g.byteLength < 0x6e0000) return null;
    return this._card ??= { mem: new Uint8Array(g.buffer, g.byteOffset + 0x660000, 0x80000), dirty: new Int32Array(g.buffer, g.byteOffset + 0x9f40, 1) };
  }
  cardByte(ch, inb) {
    const C = this.card(), pos = ch.cursor++;
    if (pos === 0) { ch.cmd = inb; ch.addr = 0; return 0xff; }
    const cmd = ch.cmd;
    if (cmd === 0x52 || cmd === 0xf1 || cmd === 0xf2) {           // address: 4 bytes (erase uses the first two)
      if (pos === 1) ch.addr = (inb & 0x7f) << 17;
      else if (pos === 2) ch.addr |= inb << 9;
      else if (pos === 3) ch.addr |= (inb & 3) << 7;
      else if (pos === 4) ch.addr |= inb & 0x7f;
      if (pos <= 4) return 0xff;
      if (cmd === 0x52) return C.mem[(ch.addr + pos - 5) & 0x7ffff];             // read array
      if (cmd === 0xf2) { const a = (ch.addr & ~0x7f) | ((ch.addr + pos - 5) & 0x7f); C.mem[a & 0x7ffff] &= inb; C.dirty[0] = 1; return 0xff; } // program a 128-byte page
      return 0xff;
    }
    if (cmd === 0x00) return pos >= 2 && pos <= 5 ? [0, 0, 0, 4][pos - 2] : 0;  // EXI ID: memory card, 4 Mbit
    if (cmd === 0x83) return 0xc1;                                               // status: ready, unlocked, not busy
    if (cmd === 0x85) return pos === 1 ? 0xc2 : 0x21;                            // flash ID
    return 0xff;                                                                 // 0x81 int enable, 0x87 wake, 0x88 sleep, 0x89 clear status
  }
  // Erase / program finish when the card is deselected, with an EXI interrupt (EXIINT)
  cardDeselect(ch) {
    const C = this.card(); if (!C) return 0;
    if (ch.cmd === 0xf1 && ch.cursor >= 3) { const a = ch.addr & 0x7e000; C.mem.fill(0xff, a, a + 0x2000); C.dirty[0] = 1; return 0x2; }
    if (ch.cmd === 0xf4) { C.mem.fill(0xff); C.dirty[0] = 1; return 0x2; }
    if (ch.cmd === 0xf2 && ch.cursor > 5) return 0x2;
    return 0;
  }

  // IPL device (channel 0, device 1): 4-byte command (address<<6 | write<<31), then data.
  iplByte(ch, inb) {
    if (ch.cursor < 4) { ch.cmd = ((ch.cmd << 8) | inb) >>> 0; ch.cursor++; if (ch.cursor === 4) this.event(`EXI IPL command ${ch.cmd.toString(16)}`); return 0; }
    const isWrite = ch.cmd >>> 31, addr = (ch.cmd >>> 6) & 0x1ffffff, off = ch.cursor++ - 4;
    if (addr === 0x800000) { // RTC: seconds since 2000-01-01
      const rtc = Math.floor((this.now() - Date.UTC(2000, 0, 1)) / 1000);
      return isWrite ? 0 : (rtc >>> (24 - 8 * (off & 3))) & 0xff;
    }
    if (addr >= 0x800004 && addr < 0x800004 + 16) { // SRAM (64 bytes)
      const i = ((addr - 0x800004) * 4 + off) & 63;
      if (isWrite) { this.sram[i] = inb; return 0; }
      return this.sram[i];
    }
    if (addr === 0x800400 && isWrite) { // UART: the game's debug text (OSReport / OSPanic)
      if (!this.lean && this.console.length < 16384) this.console += inb === 10 || (inb >= 32 && inb < 127) ? String.fromCharCode(inb) : inb === 0 ? '' : '·';
      return 0;
    }
    return 0; // IPL ROM (fonts) not modelled yet
  }

  // ---- DI: disc drive ----
  diWrite(cr) {
    if (!(cr & 1)) return;
    const cmd = this.word(0xcc006008), op = cmd >>> 24;
    const H = this.audio.hdr; if (H) { H[8]++; H[9] = this.word(0xcc00600c) * 4; H[10] = this.word(0xcc006010); H[11] = cmd; } // for stuck-game reports
    this.diTrace(cmd, this.word(0xcc00600c) * 4, this.word(0xcc006010));
    if (op === 0xa8) { // read: offset = BUF1 << 2, length = BUF2, DMA to MAR
      const off = this.word(0xcc00600c) * 4, len = this.word(0xcc006010), mar = this.word(0xcc006014) & 0x03ffffe0;
      const data = this.disc ? this.disc.readSync(off, len) : new Uint8Array(len);
      if (this.ram) this.ram.write(0x80000000 | mar, data);
      if (!this.lean && this.diLog.length < 400) this.diLog.push([off, len, mar, [...data.subarray(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('')]);
      this.event(`DI read ${len.toString(16)} bytes from disc ${off.toString(16)} -> ${mar.toString(16)}`);
      this.setWord(0xcc006018, 0);
    } else if (op === 0x12) { // inquiry: 32 bytes of drive info
      const mar = this.word(0xcc006014) & 0x03ffffe0;
      if (this.ram) this.ram.write(0x80000000 | mar, new Uint8Array(32));
      this.setWord(0xcc006018, 0);
    } else if (op === 0xe0) this.setWord(0xcc006020, 0); // request error: none
    else if (op === 0xe1) {                               // audio stream: 00 prepare (length 0 = stop at end), 01 cancel
      const st = (this.ai.stream ??= { on: false, pos: 0, end: 0, start: 0, len: 0, next: null, stopAtEnd: false, h: [0, 0, 0, 0], frac: 0 });
      const sub = (cmd >>> 16) & 0xff, off = this.word(0xcc00600c) * 4, len = this.word(0xcc006010) >>> 0;
      if (sub === 1) { st.on = false; st.next = null; }
      else if (!len) st.stopAtEnd = true;
      else if (!st.on) { Object.assign(st, { on: true, pos: off, start: off, len, end: off + len, next: null, stopAtEnd: false, h: [0, 0, 0, 0], frac: 0 }); this.event(`DI stream ${off.toString(16)}+${len.toString(16)}`); }
      else { st.next = [off, len]; st.stopAtEnd = false; }
    } else if (op === 0xe2) {                             // audio status: 00 playing, 01 current address, 02 start, 03 length
      const st = this.ai.stream, sub = (cmd >>> 16) & 0xff;
      this.setWord(0xcc006020, !st ? 0 : sub === 0 ? (st.on ? 1 : 0) : sub === 1 ? ((st.pos & ~0x7fff) >>> 2) : sub === 2 ? (st.start >>> 2) : st.len);
    } else if (op === 0xe4) { /* audio buffer config */ }
    else { this.event(`DI command ${cmd.toString(16)}`); if (this.diLog.length < 400) this.diLog.push([-1, cmd >>> 0, 0, '']); }
    // completion comes a moment later, as from a real drive: an instant TCINT can be taken inside the SDK's
    // DVDLowRead before it arms its 10 s timeout alarm, and that stale alarm then fails a later command
    // ("An error has occurred")
    if (this.lean) this.diAt = this.aiNow() + 0.4; else this.diComplete();
  }
  // last 16 disc events (GXS + 0x6fe000): count, then [what, a, b, ms] — commands, completions (0xC0..., a = PI mask) and acks (0xAC...)
  diTrace(what, a, b) {
    const g = this.gx.mem; if (g.byteLength < 0x6fe000 + 0x110) return;
    const D = new Int32Array(g.buffer, g.byteOffset + 0x6fe000, 68), k = (D[0] & 15) * 4 + 4;
    D[k] = what; D[k + 1] = a; D[k + 2] = b; D[k + 3] = Math.round(this.aiNow() % 1e9); D[0]++;
  }
  diComplete() {
    this.diTrace(0xc0000000 | (this.word(0xcc006000) & 0xffff), this.word(0xcc003004), this.word(0xcc00601c));
    this.diAt = 0;
    this.setWord(0xcc00601c, this.word(0xcc00601c) & ~1);
    this.setWord(0xcc006000, this.word(0xcc006000) | 0x10); // TCINT
    this.raise(INT.DI);
  }

  // ---- DSP control (0xCC00500A, the low half of 0xCC005008) and ARAM DMA ----
  // ---- DSP mail HLE: DSP ROM boot task, then the JAudio ucode's command protocol ----
  dspSend(mail, irq = false) { this.dsp.q.push([mail >>> 0, irq]); if (!this.dspMailFull) this.dspNext(); }
  dspNext() {
    const it = this.dsp.q.shift(); if (!it) return;
    this.dspMail = it[0]; this.dspMailFull = true;
    if (it[1]) { const a = 0xcc005008; this.setWord(a, this.word(a) | 0x80); } // DSPINT
  }
  dspRecv(m) {
    const d = this.dsp;
    if (d.state !== 'running') {                       // ROM: __DSP_boot_task mails ... 0x80F3D001, init vector
      if (d.prev === 0x80f3d001) { d.state = 'running'; d.need = -1; this.event('DSP ucode started'); this.dspSend(0xdcd10000, true); this.dspSend(0xf3551111); }
      d.prev = m; return;
    }
    if (d.need < 0) {
      if ((m >>> 16) === 0xcdd1 || m >= 0x100) return;  // task-switch acks from __DSPHandler, not commands
      d.need = m || 1; d.cmd = []; return;              // DSPSendCommands2: count first, then the command words
    }
    d.cmd.push(m);
    if (d.cmd.length < d.need) return;
    const c = d.cmd[0] >>> 0; d.need = -1;
    if ((c >>> 24) === 0x82) { d.frames++; this.audio.hdr && this.audio.hdr[4]++; d.sync = [c, d.cmd[1] >>> 0, d.cmd[2] >>> 0]; } // DsyncFrame: rendered on the next update
    else {
      if ((c >>> 24) === 0x81 && this.ram) { d.setup = d.cmd.map((x) => x >>> 0); this.audio.setup(this.ram, d.setup); } // DsetupTable
      // only commands sent with a callback (DsetupTable 0x81, 0x8D) expect a reply (DspFinishWork matches c >> 16);
      // DSPReleaseHalt2 (4 per sub-frame) and the rest are one-way, and a reply would cost the CPU an interrupt
      if ((c >>> 24) === 0x81 || (c >>> 24) === 0x8d) this.dspReply(0xf3550000 | (c >>> 16));
    }
  }
  dspReply(mail) { this.dspSend(0xdcd10004, true); this.dspSend(mail); } // req callback (syncDSP) reads the 2nd mail
  dspCrWrite(a, size, v, old) {
    const cr = (this.word(0xcc005008) & 0xffff);
    // interrupt bits AIDINT 0x08, ARINT 0x20, DSPINT 0x80 are write-1-to-clear
    const prev = old & 0xffff, keep = prev & 0xa8 & ~(cr & 0xa8);
    let n = (cr & ~0xa8) | keep;
    if (cr & 0x1) { // DSP reset: the DSP ROM boots and mails 0x8071FEED to the CPU
      n &= ~0x1; this.dsp = { state: 'rom', q: [], prev: 0, need: -1, cmd: [], frames: 0 }; this.dspMail = 0x8071feed; this.dspMailFull = true; this.event('DSP reset -> mail 8071feed');
    }
    if ((prev & 0x4) && !(cr & 0x4) && this.dsp.state === 'rom') { // halt released: the DSP runs its loaded code and mails back when ready
      this.dspMail = 0x8071feed; this.dspMailFull = true; this.event('DSP halt released -> mail');
    }
    n &= ~0x200; // ARAM DMA never busy (completes instantly)
    this.setWord(0xcc005008, (this.word(0xcc005008) & 0xffff0000) | n);
  }
  aramDma(count) {
    const mm = this.word(0xcc005020) & 0x03ffffe0, ar = this.word(0xcc005024) & 0x03ffffe0, n = count & 0x7fffffff, toRam = count >>> 31;
    this.aram ??= new Uint8Array(0x1000000);
    // 16 MiB of ARAM and no expansion: the part of a transfer past 16 MiB reads as zeros and drops writes
    // (if it wrapped, the SDK's size probe in __ARChecksize would detect a 4 MiB expansion and report 20 MiB)
    if (this.ram && n) {
      const inN = Math.max(0, Math.min(n, 0x1000000 - ar));
      if (toRam) { const buf = new Uint8Array(n); if (inN) buf.set(this.aram.subarray(ar, ar + inN)); this.ram.write(0x80000000 | mm, buf); }
      else if (inN) this.aram.set(this.ram.read(0x80000000 | mm, inN), ar);
    }
    this.setWord(0xcc005028, 0);
    this.setWord(0xcc005008, this.word(0xcc005008) | 0x20); // ARINT
    this.raise(INT.DSP);
  }

  // ---- AI: streaming sample counter runs in real time while PSTAT is set (32 or 48 kHz) ----
  aiNow() { return typeof performance !== 'undefined' ? performance.timeOrigin + performance.now() : this.now(); }
  aiRate() { return (this.word(0xcc006c00) & 2) ? 48000 : 32000; }
  aiCount() { const a = this.ai; return (a.playing ? a.base + Math.floor(((this.aiNow() - a.start) * this.aiRate()) / 1000) : a.base) >>> 0; }
  aiCrWrite(nw, old) {
    const a = this.ai, cur = this.aiCount(), now = this.aiNow();
    let v = (nw & ~8) | (old & 8 & ~nw);                 // AIINT (bit 3) is write-1-to-clear
    if (nw & 0x20) { a.base = 0; a.start = now; a.fired = false; v &= ~0x20; } // SCRESET
    else { a.base = cur; a.start = now; }
    a.playing = !!(v & 1);
    this.setWord(0xcc006c00, v);
  }
  // AI DMA (DSP interface 0x5030/0x5032 address, 0x5036 length in 32-byte blocks + enable bit 15). The
  // latched block "plays" for its length at 32 kHz; latching the next one raises AIDINT, as on hardware.
  aiDmaCtrl(nw, old) {
    const a = this.ai, on = !!(nw & 0x8000);
    if (on && !(old & 0x8000)) { a.dmaOn = true; a.dmaNext = this.aiNow(); this.aiDmaLatch(a.dmaNext); }
    else if (!on) a.dmaOn = false;
  }
  aiDmaLatch(now) {
    const a = this.ai, addr = this.word(0xcc005030) & 0x03ffffe0, len = (this.word(0xcc005034) & 0x7fff) * 32;
    if (len && this.ram) { const b = this.ram.read(0x80000000 | addr, len); this.streamMix(b); this.audio.push(b); }
    const dur = (Math.max(len, 32) / 4) * 1000 / 32000;
    a.dmaNext = (a.dmaNext ?? now) + dur; if (a.dmaNext < now - 100) a.dmaNext = now + dur;
    this.aiDmaBlocks = (this.aiDmaBlocks ?? 0) + 1; if (this.audio.hdr) this.audio.hdr[5]++;
    this.setWord(0xcc005008, this.word(0xcc005008) | 0x8); // AIDINT
    this.raise(INT.DSP);
  }
  // Disc audio streaming (WW's background music: JASHardStream). 48 kHz DVD ADPCM, 32-byte chunks of 28 stereo
  // samples, mixed into each AI DMA block (32 kHz, big-endian R,L) at the AI stream volume, paced by the DMA itself.
  streamMix(b) {
    const st = this.ai.stream, cr = this.word(0xcc006c00);
    if (!st || !st.on || !this.disc || !(cr & 1)) return;
    const vr = this.word(0xcc006c04), vl = (vr & 0xff) / 255, vrr = ((vr >>> 8) & 0xff) / 255;
    const frames = b.length >> 2, ratio = (cr & 2) ? 48000 / 32000 : 1, need = Math.ceil(frames * ratio) + 2;
    const pcm = this.streamDecode(st, need);
    let f = st.frac;
    for (let i = 0; i < frames; i++) {
      const k = f | 0, t = f - k, l = pcm[2 * k] + (pcm[2 * k + 2] - pcm[2 * k]) * t, r = pcm[2 * k + 1] + (pcm[2 * k + 3] - pcm[2 * k + 1]) * t;
      const q = i * 4, R0 = (b[q] << 24 >> 16) | b[q + 1], L0 = (b[q + 2] << 24 >> 16) | b[q + 3];
      let R = Math.round(R0 + r * vrr), L = Math.round(L0 + l * vl);
      R = R > 32767 ? 32767 : R < -32768 ? -32768 : R; L = L > 32767 ? 32767 : L < -32768 ? -32768 : L;
      b[q] = R >> 8; b[q + 1] = R; b[q + 2] = L >> 8; b[q + 3] = L;
      f += ratio;
    }
    const used = f | 0; st.frac = f - used;
    if (this.audio.hdr) { this.audio.hdr[13] = st.on ? 1 : 0; this.audio.hdr[14] = st.pos >>> 2; }
    st.carry = Array.from(pcm.subarray(2 * used, 2 * need)); // samples decoded but not yet played
  }
  streamDecode(st, n) {
    const out = new Float32Array(2 * n + 4); let k = 0;
    if (st.carry) { for (let i = 0; i < st.carry.length && k < 2 * n; i++) out[k++] = st.carry[i]; st.carry = null; }
    while (k < 2 * n) {
      if (st.pos >= st.end) {
        if (st.next && !st.stopAtEnd) { [st.pos, st.len] = st.next; st.start = st.pos; st.end = st.pos + st.len; st.next = null; }
        else if (!st.stopAtEnd && st.len) { st.pos = st.start; }            // the drive loops the prepared track
        else { st.on = false; break; }
      }
      const blk = st.pos & ~0x7fff;
      if (this.streamBlk !== blk) { this.streamBuf = this.disc.readSync(blk, 0x8000); this.streamBlk = blk; }
      const c = this.streamBuf.subarray(st.pos - blk, st.pos - blk + 32), h = st.h;
      for (let i = 0; i < 28; i++) { out[k++] = adp(c[4 + i] & 15, c[0], h, 0); out[k++] = adp(c[4 + i] >> 4, c[1], h, 2); }
      st.pos += 32;
    }
    return out;
  }
  // PI interrupt cause, derived from each device's own status/mask bits
  cause() {
    let c = 0; const w = (a) => this.word(a);
    for (let k = 0; k < 4; k++) { const d = w(0xcc002030 + 4 * k); if ((d & 0x80000000) && (d & 0x10000000)) c |= INT.VI; }
    const disr = w(0xcc006000); if (((disr & 0x10) && (disr & 0x8)) || ((disr & 0x4) && (disr & 0x2)) || ((disr & 0x40) && (disr & 0x20))) c |= INT.DI;
    for (let k = 0; k < 3; k++) { const s = w(0xcc006800 + 0x14 * k); if (((s & 2) && (s & 1)) || ((s & 8) && (s & 4)) || ((s & 0x800) && (s & 0x400))) c |= INT.EXI; }
    const aicr = w(0xcc006c00); if ((aicr & 8) && (aicr & 4)) c |= INT.AI;
    const sic = w(0xcc006434); if (((sic & 0x80000000) && (sic & 0x40000000)) || ((sic & 0x20000000) && (sic & 0x10000000))) c |= INT.SI;
    if ((this.peIsr & 4) && (this.peIsr & 1)) c |= INT.PE_TOKEN;
    if ((this.peIsr & 8) && (this.peIsr & 2)) c |= INT.PE_FINISH;
    const dcr = w(0xcc005008) & 0xffff; if (((dcr & 0x80) && (dcr & 0x100)) || ((dcr & 0x20) && (dcr & 0x40)) || ((dcr & 0x8) && (dcr & 0x10))) c |= INT.DSP;
    return c;
  }
  // called regularly from the run loop: video retrace interrupts at 60 Hz
  update(nowMs) {
    const d = this.dsp;
    if (d.frames > 0 && d.sync) {                      // render the DSP frame, then one "sub-frame done" mail per sub-frame
      d.frames = 0; const [c, bl, br] = d.sync, sub = ((c >>> 16) & 0xff) || 7;
      if (this.ram) { this.audio.aram = this.aram ?? this.audio.aram; if (!this.audio.tbl && d.setup) this.audio.setup(this.ram, d.setup); this.audio.frame(this.ram, sub * 80, bl, br, c & 0xffff); }
      for (let k = 0; k < sub; k++) this.dspReply(0xf355ff00);
      this.audioFrames = (this.audioFrames ?? 0) + 1;
    }
    if (this.diAt && nowMs >= this.diAt) this.diComplete();
    const a = this.ai;
    if (a.dmaOn && nowMs >= a.dmaNext) this.aiDmaLatch(nowMs);
    this.nextVI ??= nowMs;
    if (nowMs >= this.nextVI) {
      this.nextVI += 1000 / 60; if (nowMs > this.nextVI + 100) this.nextVI = nowMs + 1000 / 60;
      this.retraces = (this.retraces ?? 0) + 1;
      const cr = this.word(0xcc006c00);
      if ((cr & 0x10) && this.ai.playing) { const n = this.aiCount(), it = this.word(0xcc006c0c) >>> 0; if (n >= it && !this.ai.fired) { this.ai.fired = true; this.setWord(0xcc006c00, cr | 8); } else if (n < it) this.ai.fired = false; }
      for (let k = 0; k < 4; k++) { const a = 0xcc002030 + 4 * k, d = this.word(a); if (d & 0x10000000) this.setWord(a, d | 0x80000000); }
      this.siVblank();
    }
  }
  pending() { return this.cause() & this.word(0xcc003004); }
  serialize() {
    // play mode ("lean"): the CPU moves between thread workers hundreds of times a second and this state goes with it
    // as JSON, so leave out the diagnostic logs (they only matter for probe reports)
    if (this.lean) return { lean: true, regs: [...this.regs], exi: this.exi, sram: [...this.sram], dspMail: this.dspMail, dspMailFull: this.dspMailFull, dsp: this.dsp,
      nextVI: this.nextVI ?? null, retraces: this.retraces ?? 0, peIsr: this.peIsr, peToken: this.peToken, gx: this.gx.serialize(), ai: this.ai, fifoBytes: this.fifoBytes, viLine: this.viLine,
      aiDmaBlocks: this.aiDmaBlocks ?? 0, audioFrames: this.audioFrames ?? 0, diAt: this.diAt ?? 0 };
    return { regs: [...this.regs], log: [...this.log], events: this.events, fifoBytes: this.fifoBytes, viLine: this.viLine,
      exi: this.exi, sram: [...this.sram], dspMail: this.dspMail, dspMailFull: this.dspMailFull, dsp: this.dsp, nextVI: this.nextVI ?? null, retraces: this.retraces ?? 0, console: this.console, diLog: this.diLog, dspLog: this.dspLog,
      peIsr: this.peIsr, peToken: this.peToken, gx: this.gx.serialize(), ai: this.ai, diAt: this.diAt ?? 0 };
  }
  deserialize(o) {
    this.lean = !!o.lean;
    if (o.lean) {
      this.regs = new Map(o.regs); this.exi = o.exi; this.sram = Uint8Array.from(o.sram); this.dspMail = o.dspMail; this.dspMailFull = o.dspMailFull; this.dsp = o.dsp;
      this.nextVI = o.nextVI ?? undefined; this.retraces = o.retraces; this.peIsr = o.peIsr; this.peToken = o.peToken; this.gx.deserialize(o.gx); this.ai = o.ai;
      this.fifoBytes = o.fifoBytes; this.viLine = o.viLine; this.aiDmaBlocks = o.aiDmaBlocks; this.audioFrames = o.audioFrames; this.diAt = o.diAt ?? 0;
      this.events = []; this.log.clear(); this.diLog = []; this.dspLog = []; this.console = '';
      return;
    }
    this.regs = new Map(o.regs); this.log = new Map(o.log); this.events = o.events; this.fifoBytes = o.fifoBytes; this.viLine = o.viLine;
    this.exi = o.exi; this.sram = Uint8Array.from(o.sram); this.dspMail = o.dspMail; this.dspMailFull = o.dspMailFull; if (o.dsp) this.dsp = o.dsp;
    this.nextVI = o.nextVI ?? undefined; this.retraces = o.retraces; this.console = o.console ?? ''; this.diLog = o.diLog ?? []; this.dspLog = o.dspLog ?? [];
    this.peIsr = o.peIsr ?? 0; this.peToken = o.peToken ?? 0; this.gx.deserialize(o.gx); if (o.ai) this.ai = o.ai; this.diAt = o.diAt ?? 0;
  }
  summary(limit = 12) {
    const byBlock = new Map();
    for (const [k, n] of this.log) { const b = blockName(parseInt(k.slice(2), 16)); byBlock.set(b, (byBlock.get(b) ?? 0) + n); }
    return {
      blocks: [...byBlock].sort((x, y) => y[1] - x[1]),
      top: [...this.log].sort((x, y) => y[1] - x[1]).slice(0, limit),
      fifoBytes: this.fifoBytes, gx: { ...this.gx.stats, peIsr: this.peIsr, peToken: this.peToken }, events: this.events.slice(0, 12), retraces: this.retraces ?? 0,
    };
  }
}

// Valid SRAM with correct checksums (English, stereo, no offsets).
function defaultSram() {
  const s = new Uint8Array(64), dv = new DataView(s.buffer);
  s[0x12] = 0; s[0x13] = 0x2c;             // language (0 English ... 4 Italian), flags 0x2c (progressive off, stereo)
  s[0x3a] = s[0x3b] = 0xff;                // checksum of the memory cards' (all-zero) flash IDs
  let sum = 0, inv = 0;
  for (let i = 0x0c; i < 0x14; i += 2) { const w = dv.getUint16(i); sum = (sum + w) & 0xffff; inv = (inv + (~w & 0xffff)) & 0xffff; }
  dv.setUint16(0, sum); dv.setUint16(2, inv);
  return s;
}
// one DVD ADPCM (AIS stream) sample; h[o], h[o+1] are this channel's two history values
function adp(bits, q, h, o) {
  let hist = 0; const h1 = h[o], h2 = h[o + 1];
  switch (q >> 4) { case 1: hist = h1 * 0x3c; break; case 2: hist = h1 * 0x73 - h2 * 0x34; break; case 3: hist = h1 * 0x62 - h2 * 0x37; break; }
  hist = (hist + 0x20) >> 6; hist = hist > 0x1fffff ? 0x1fffff : hist < -0x200000 ? -0x200000 : hist;
  const cur = ((((bits << 12) << 16 >> 16) >> (q & 15)) << 6) + hist;
  h[o + 1] = h1; h[o] = cur;
  const s = cur >> 6; return s > 32767 ? 32767 : s < -32768 ? -32768 : s;
}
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
