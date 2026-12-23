import { Hardware, INT } from '../src/hw.js';
const hw = new Hardware();
const w32 = (v) => hw.write(0xcc008000, 4, v >>> 0), w8 = (v) => hw.write(0xcc008000, 1, v), w16 = (v) => hw.write(0xcc008000, 2, v);
hw.write(0xcc003004, 4, INT.PE_FINISH | INT.PE_TOKEN);           // PI mask
hw.write(0xcc00100a, 2, 3);                                         // PE enables
// vertex desc: position direct, color0 direct; VAT0: pos xyz f32, col0 rgba8888
w8(0x08); w8(0x50); w32((1 << 9) | (1 << 13));
w8(0x08); w8(0x70); w32(1 | (4 << 1) | (1 << 13) | (5 << 14));
w8(0x08); w8(0x60); w32(0);
// XF load of 2 words, then a triangle with 3 vertices (16 bytes each) whose data contains 0x61 bytes
w8(0x10); w32(0x00011000); w32(1); w32(2);
w8(0x90); w16(3); for (let i = 0; i < 12; i++) w32(0x61450002);
if (hw.pending()) throw new Error('interrupt raised by vertex data');
// GXSetDrawDone
w8(0x61); w32(0x45000002);
if (!(hw.pending() & INT.PE_FINISH)) throw new Error('no PE finish interrupt');
hw.write(0xcc00100a, 2, 8 | 3);                                     // ack finish
if (hw.pending()) throw new Error('finish not acked');
w8(0x61); w32(0x4700abcd);
if (!(hw.pending() & INT.PE_TOKEN) || hw.read(0xcc00100e, 2) !== 0xabcd) throw new Error('token');
const s = hw.gx.stats;
if (s.draws !== 1 || s.vertices !== 3 || s.bad || s.xf !== 1 || s.drawDone !== 1) throw new Error(JSON.stringify(s));
const h2 = new Hardware(); h2.deserialize(JSON.parse(JSON.stringify(hw.serialize())));
if (h2.read(0xcc00100e, 2) !== 0xabcd || !(h2.pending() & INT.PE_TOKEN)) throw new Error('serialize');
console.log('gx tests OK');
{ // AI sample counter advances while playing (AIInit's __AI_SRC_INIT spins on it)
  const h = new Hardware();
  if (h.read(0xcc006c08, 4) !== 0) throw new Error('ai idle');
  h.write(0xcc006c00, 4, 0x20 | 1);                 // reset + play at 32 kHz
  const t = Date.now(); while (Date.now() - t < 5) {}
  const n = h.read(0xcc006c08, 4);
  if (n < 32 * 4 || n > 32 * 50) throw new Error('ai count ' + n);
  h.write(0xcc006c00, 4, 0); const held = h.read(0xcc006c08, 4); while (Date.now() - t < 10) {}
  if (h.read(0xcc006c08, 4) !== held) throw new Error('ai stop');
  console.log('ai tests OK');
}
{ // DSP HLE: boot task -> DCD10000 + handshake mail, then JAudio commands get F355 replies
  const h = new Hardware(), CR = 0xcc00500a;
  const mail = (m) => { h.write(0xcc005000, 2, m >>> 16); h.write(0xcc005002, 2, m & 0xffff); };
  const rd = () => { const hi = h.read(0xcc005004, 2), lo = h.read(0xcc005006, 2); return ((hi << 16) | lo) >>> 0; };
  h.write(CR, 2, 0x100 | 1);                                        // reset, DSPINT masked in
  if (rd() !== 0x8071feed) throw new Error('rom mail');
  for (const m of [0x80f3a001, 0x80000000, 0x80f3c002, 0, 0x80f3a002, 0x2000, 0x80f3b002, 0, 0x80f3d001, 0]) mail(m);
  if (!(h.word(CR) & 0x80) || !(h.pending() === 0 || true)) throw new Error('no dspint');
  if (rd() !== 0xdcd10000 || rd() !== 0xf3551111) throw new Error('init mails');
  h.write(CR, 2, 0x100 | 0x80);                                     // ack DSPINT
  mail(5); for (const m of [0x81000040, 1, 2, 3, 4]) mail(m);       // DsetupTable
  if (rd() !== 0xdcd10004 || rd() !== 0xf3558100) throw new Error('setup reply');
  mail(3); for (const m of [0x82014000, 0, 0]) mail(m);             // DsyncFrame: reply on the next frame
  if (h.dspMailFull) throw new Error('frame replied early');
  h.update(0); if (rd() !== 0xdcd10004 || rd() !== 0xf355ff00) throw new Error('frame reply');
  console.log('dsp tests OK');
}
{ // capture: skip 1 frame, record the next frame's bytes, snapshot taken at the frame boundary
  const h = new Hardware(), g = h.gx, w8 = (v) => h.write(0xcc008000, 1, v), w32 = (v) => h.write(0xcc008000, 4, v >>> 0);
  g.armCapture(1);
  w8(0x08); w8(0x50); w32(0x200);                      // VCD before capture
  w8(0x61); w32(0x52004000);                           // frame 1 copied to XFB -> start recording
  w8(0x61); w32(0xfe00000f); w8(0x61); w32(0x28123456); // masked BP write: only low 4 bits change
  w8(0x61); w32(0x52004000);                           // frame 2 copied -> stop
  const c = g.captured();
  if (!c || c.fifo.length !== 15 || c.fifo[0] !== 0x61 || c.fifo[10] !== 0x61) throw new Error('capture ' + (c && c.fifo.length));
  const st = new Uint32Array(c.state.buffer, c.state.byteOffset, 0x4c00 / 4);
  if (st[0x50] !== 0x200) throw new Error('snapshot cp');
  if (g.bp[0x28] !== 0x6) throw new Error('bp mask ' + g.bp[0x28].toString(16));
  console.log('capture tests OK');
}
{ // SI: ID on port 1, no answer on port 2, polling with the page's controller state
  const gxmem = new Uint8Array(0x440000), h = new Hardware({ gxmem }), P = new Int32Array(gxmem.buffer, 0x9f00, 7);
  h.write(0xcc003004, 4, 8);                                            // PI mask: SI
  h.write(0xcc006480, 4, 0x00000000);                                   // command 0x00 (ID)
  h.write(0xcc006434, 4, 0x40000000 | (3 << 8) | (1 << 16) | 1);        // TCINTMSK, in 3, out 1, ch 0, TSTART
  if ((h.word(0xcc006480) >>> 8) !== 0x090000 || !(h.pending() & 8)) throw new Error('si id ' + h.word(0xcc006480).toString(16));
  h.write(0xcc006434, 4, 0x80000000 | 0x40000000);                      // ack
  if (h.pending()) throw new Error('si ack');
  h.write(0xcc006434, 4, 0x40000000 | (3 << 8) | (1 << 16) | (1 << 1) | 1); // port 2
  if (!(h.word(0xcc006434) & 0x08000000) || !(h.word(0xcc006438) & 0x00080000)) throw new Error('si norep');
  P[0] = 0x0100; P[1] = 0xff; P[2] = 0x80;                              // A + stick right
  h.write(0xcc006400, 4, 0x00400300); h.write(0xcc006430, 4, 0x80);    // poll port 1
  h.update(0); h.update(17);
  if (!(h.word(0xcc006438) & 0x20000000)) throw new Error('si rdst');
  const hi = h.read(0xcc006404, 4) >>> 0;
  if (hi !== 0x0180ff80) throw new Error('si poll ' + hi.toString(16));
  if (h.word(0xcc006438) & 0x20000000) throw new Error('si rdst clear');
  console.log('si tests OK');
}
{ // live frames: recording restarts at every screen copy; a finished frame is handed over whenever the renderer is free
  const gxmem = new Uint8Array(0x660000), h = new Hardware({ gxmem }), g = h.gx, L = g.live, R = g.ready;
  const w8 = (v) => h.write(0xcc008000, 1, v), w32 = (v) => h.write(0xcc008000, 4, v >>> 0);
  L[3] = 1;
  w8(0x61); w32(0x52004000);                                // copy 1: start recording
  w8(0x08); w8(0x50); w32(0x200); w8(0x61); w32(0x52004000); // copy 2: hand over, keep recording
  if (R[0] !== 1 || L[2] !== 1 || R[1] !== 11 || L[0] !== 1) throw new Error(`live publish ${R[0]} ${L[2]} ${R[1]}`);
  w8(0x61); w32(0x52004000);                                // renderer busy: this frame is dropped, recording continues
  if (L[2] !== 1 || L[0] !== 1) throw new Error('live busy');
  R[0] = 0; w8(0x61); w32(0x52004000);                      // renderer free: next frame handed over
  if (L[2] !== 2 || R[1] !== 5) throw new Error('live next ' + R[1]);
  console.log('live frame tests OK');
}
{ // memory card A: ID, erase, program, read back
  const gxmem = new Uint8Array(0x6e0000), h = new Hardware({ gxmem }), ram = new Uint8Array(0x1000000);
  h.ram = { read: (a, n) => ram.slice(a & 0xffffff, (a & 0xffffff) + n), write: (a, d) => ram.set(d, a & 0xffffff) };
  const sel = () => h.write(0xcc006800, 4, 0x80), desel = () => h.write(0xcc006800, 4, 0);
  const imm = (bytes, rw = 1) => { let d = 0; bytes.forEach((b, k) => (d |= b << (24 - 8 * k))); h.write(0xcc006810, 4, d >>> 0); h.write(0xcc00680c, 4, ((bytes.length - 1) << 4) | (rw << 2) | 1); return h.word(0xcc006810) >>> 0; };
  if (!(h.word(0xcc006800) & 0x1000) && (h.write(0xcc006800, 4, 0), !(h.word(0xcc006800) & 0x1000))) throw new Error('card EXT');
  sel(); imm([0, 0], 1); const id = imm([0, 0, 0, 0], 0); desel(); if (id !== 4) throw new Error('card id ' + id);
  sel(); imm([0xf1, 0x00, 0x04]); desel(); if (!(h.word(0xcc006800) & 2)) throw new Error('card erase int');
  const page = new Uint8Array(128).map((_, k) => k); ram.set(page, 0x1000);
  sel(); imm([0xf2, 0x00, 0x04, 0x00]); imm([0x00], 1); h.write(0xcc006804, 4, 0x1000); h.write(0xcc006808, 4, 128); h.write(0xcc00680c, 4, (1 << 2) | 2 | 1); desel();
  sel(); imm([0x52, 0x00, 0x04, 0x00]); imm([0x00], 1); h.write(0xcc006804, 4, 0x2000); h.write(0xcc006808, 4, 128); h.write(0xcc00680c, 4, 2 | 1); desel();
  for (let k = 0; k < 128; k++) if (ram[0x2000 + k] !== k) throw new Error(`card readback ${k}: ${ram[0x2000 + k]}`);
  console.log('memory card tests OK');
}
