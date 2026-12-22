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
