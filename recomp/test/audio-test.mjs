// Audio HLE: voice mixing from ARAM into DsyncFrame buffers, end/done flag, AFC decode, AI DMA -> ring.
import assert from 'node:assert/strict';
import { Hardware } from '../src/hw.js';
import { GXS_SIZE } from '../src/ppc.js';
import { AudioDSP, AUD_OFF } from '../src/audio.js';

const mem = new Uint8Array(0x2000000), dv = new DataView(mem.buffer);
const ram = { read: (a, n) => mem.slice(a & 0x1ffffff, (a & 0x1ffffff) + n), write: (a, b) => mem.set(b, a & 0x1ffffff) };
const aram = new Uint8Array(0x1000000), gx = new Uint8Array(new SharedArrayBuffer(GXS_SIZE));
for (let i = 0; i < 32000; i++) { const s = Math.round(Math.sin(i * 2 * Math.PI / 32) * 10000); aram[0x1000 + 2 * i] = (s >> 8) & 255; aram[0x1001 + 2 * i] = s & 255; }
const TBL = 0x100000;
function voice(v, { src = 16, base = 0x1000, end = 32000, loop = 0, pitch = 0x1000 } = {}) {
  const o = TBL + v * 0x180; mem.fill(0, o, o + 0x180);
  dv.setUint16(o, 1); dv.setUint16(o + 4, pitch); dv.setUint16(o + 8, 1);
  dv.setUint16(o + 0x10, 0x0d00); dv.setInt16(o + 0x12, 0x7fff); dv.setInt16(o + 0x14, 0x7fff);
  dv.setUint16(o + 0x18, 0x0d60); dv.setInt16(o + 0x1a, 0x4000); dv.setInt16(o + 0x1c, 0x4000);
  dv.setUint16(o + 0x100, src); dv.setUint16(o + 0x102, loop); dv.setUint32(o + 0x114, end); dv.setUint32(o + 0x118, base);
}
const a = new AudioDSP(gx, aram);
a.setup(ram, [0x81000040, 0x80000000 | TBL, 0, 0, 0]);
voice(0);
a.frame(ram, 560, 0x80200000, 0x80201000, 0x1000);
let rl = 0, rr = 0; for (let i = 0; i < 560; i++) { rl += dv.getInt16(0x200000 + 2 * i) ** 2; rr += dv.getInt16(0x201000 + 2 * i) ** 2; }
rl = Math.sqrt(rl / 560); rr = Math.sqrt(rr / 560);
assert.ok(Math.abs(rl - 7071) < 400, 'left rms ' + rl); assert.ok(Math.abs(rr - 3535) < 300, 'right rms ' + rr);
assert.equal(dv.getUint16(TBL + 8), 0, 'reset flag cleared');
// non-looping end -> done flag
voice(1, { end: 100 });
a.frame(ram, 560, 0x80200000, 0x80201000, 0x1000);
assert.equal(dv.getUint16(TBL + 0x180 + 2), 1, 'done after end');
assert.equal(dv.getUint16(TBL + 2), 0, 'long voice still running');
// looping voice keeps going
voice(2, { end: 64, loop: 1 }); dv.setUint32(TBL + 0x300 + 0x110, 0);
for (let f = 0; f < 3; f++) a.frame(ram, 560, 0x80200000, 0x80201000, 0x1000);
assert.equal(dv.getUint16(TBL + 0x300 + 2), 0, 'loop never ends');
// AFC 4-bit decode: header 0x00 (scale 1, coef 0) -> raw nibbles
aram.set([0x00, 0x12, 0x3f, 0x70, 0x00, 0, 0, 0, 0], 0x80000);
a.decode(0x80000, 9, 0, 3 * 32); assert.deepEqual([...a.st.subarray(3 * 32 + 8, 3 * 32 + 14)], [1, 2, 3, -1, 7, 0]);
// AI DMA through the hardware model -> ring + AIDINT
const hw = new Hardware({ ram, aram, gxmem: gx });
for (let i = 0; i < 560; i++) { dv.setInt16(0x300000 + 4 * i, 100 + i); dv.setInt16(0x300002 + 4 * i, -i); } // R, L
hw.write(0xcc005030, 4, 0x00300000); hw.write(0xcc005034, 4, 0x8000 | (2240 / 32));
const H = new Int32Array(gx.buffer, AUD_OFF, 4), ring = new Int16Array(gx.buffer, AUD_OFF + 0x40, 64);
assert.equal(H[0], 560, 'ring advanced one DMA block');
assert.deepEqual([ring[0], ring[1], ring[2], ring[3]], [0, 100, -1, 101], 'L,R order in ring');
assert.ok(hw.word(0xcc005008) & 8, 'AIDINT raised');
hw.update(hw.aiNow() + 20); assert.equal(H[0], 1120, 'next block latched after its 17.5 ms');
console.log('audio tests OK');
// reverb send produces a decaying tail after the voice stops
{
  const b = new AudioDSP(gx, aram); b.setup(ram, [0x81000040, 0x80000000 | TBL, 0, 0, 0]);
  for (let v = 0; v < 4; v++) dv.setUint16(TBL + v * 0x180, 0);
  voice(0, { end: 400 }); const o = TBL; dv.setUint16(o + 0x10, 0x0e80); dv.setUint16(o + 0x18, 0x0ee0);
  b.frame(ram, 560, 0x80200000, 0x80201000, 0x1000); dv.setUint16(TBL, 0);
  b.frame(ram, 560, 0x80200000, 0x80201000, 0x1000);
  let e = 0; for (let i = 0; i < 560; i++) e += Math.abs(dv.getInt16(0x200000 + 2 * i));
  assert.ok(e / 560 > 5, 'reverb tail ' + e / 560);
  for (let f = 0; f < 200; f++) b.frame(ram, 560, 0x80200000, 0x80201000, 0x1000);
  e = 0; for (let i = 0; i < 560; i++) e += Math.abs(dv.getInt16(0x200000 + 2 * i));
  assert.ok(e / 560 < 1, 'tail decays ' + e / 560);
  console.log('reverb OK');
}
// disc audio stream (DI 0xE1) mixed into the AI DMA block at 48 kHz -> 32 kHz, then looped
{
  const discBytes = new Uint8Array(0x20000);
  for (let c = 0; c < 0x10000 / 32; c++) { const o = 0x8000 + c * 32; discBytes[o] = 0; discBytes[o + 1] = 0; discBytes.fill(0x21, o + 4, o + 32); } // L=1, R=2 (x4096)
  const disc = { readSync: (off, n) => discBytes.slice(off, off + n) };
  const h2 = new Hardware({ ram, aram, gxmem: new Uint8Array(new SharedArrayBuffer(GXS_SIZE)), disc });
  h2.write(0xcc006c00, 4, 3); h2.write(0xcc006c04, 4, 0xffff);           // play, 48 kHz, full volume
  h2.write(0xcc006008, 4, 0xe1000000); h2.write(0xcc00600c, 4, 0x8000 >> 2); h2.write(0xcc006010, 4, 0x10000); h2.write(0xcc00601c, 4, 1);
  h2.write(0xcc006008, 4, 0xe2000000); h2.write(0xcc00601c, 4, 1); assert.equal(h2.word(0xcc006020), 1, 'stream playing');
  mem.fill(0, 0x300000, 0x300000 + 2240);
  h2.write(0xcc005030, 4, 0x00300000); h2.write(0xcc005034, 4, 0x8000 | 70);
  const ring2 = new Int16Array(h2.gx.mem.buffer, h2.gx.mem.byteOffset + AUD_OFF + 0x40, 64);
  assert.equal(ring2[20], 4096, 'stream left'); assert.equal(ring2[21], 8192, 'stream right');
  for (let i = 0; i < 60; i++) h2.update(h2.aiNow() + 20 * (i + 1));
  assert.ok(h2.ai.stream.on && h2.ai.stream.pos > 0x8000, 'stream keeps playing (loops)');
  console.log('stream OK');
}
// direct PCM (type 33): PCM16 ring in main RAM, position reported in 0x6c / 0x74
{
  const c = new AudioDSP(gx, aram); c.setup(ram, [0x81000040, 0x80000000 | TBL, 0, 0, 0]);
  for (let v = 0; v < 4; v++) dv.setUint16(TBL + v * 0x180, 0);
  const RB = 0x400000; for (let i = 0; i < 1000; i++) dv.setInt16(RB + 2 * i, i < 500 ? 8000 : -8000);
  voice(0, { src: 33, base: 0x80000000 | RB, end: 1000 << 16 }); dv.setUint32(TBL + 0x74, 5000);
  c.frame(ram, 560, 0x80200000, 0x80201000, 0x1000);
  assert.equal(dv.getInt16(0x200000 + 2 * 100), Math.round(8000 * 0x7fff / 32768), 'direct pcm left');
  assert.equal(dv.getUint32(TBL + 0x6c) >>> 16, 1000 - 560, 'loop remain');
  assert.equal(dv.getUint32(TBL + 0x74), 5000 - 560, 'remain');
  c.frame(ram, 560, 0x80200000, 0x80201000, 0x1000);   // wraps past 1000
  assert.equal(dv.getUint32(TBL + 0x6c) >>> 16, 1000 - 120, 'wrapped');
  console.log('direct pcm OK');
}
// auto mixer (sound effects): volume at 0x54/0x56, pan in 0x50's high byte
{
  const c = new AudioDSP(gx, aram); c.setup(ram, [0x81000040, 0x80000000 | TBL, 0, 0, 0]);
  for (let v = 0; v < 4; v++) dv.setUint16(TBL + v * 0x180, 0);
  voice(0); const o = TBL; for (let m = 0; m < 6; m++) dv.setUint16(o + 0x10 + m * 8, m ? 0 : 0x4861);
  dv.setUint16(o + 0x50, 0x0000); dv.setUint16(o + 0x54, 0x7fff); dv.setUint16(o + 0x56, 0x7fff); dv.setUint16(o + 0x58, 1);  // hard left
  c.frame(ram, 560, 0x80200000, 0x80201000, 0x1000);
  let l = 0, r = 0; for (let i = 0; i < 560; i++) { l += Math.abs(dv.getInt16(0x200000 + 2 * i)); r += Math.abs(dv.getInt16(0x201000 + 2 * i)); }
  assert.ok(l / 560 > 3000 && r / 560 < 50, 'auto mixer pan left ' + l / 560 + ' ' + r / 560);
  console.log('auto mixer OK');
}
