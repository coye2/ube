// A small synthetic GX frame that uses everything native/gxa.c has to translate. Writes ram.bin, gxstate.bin, fifo.bin
// (for native/fifoplay.c) and ref.ppm from the software renderer (src/gx-raster.js, which does not do copies to textures).
// usage: node test/gxa-scene.mjs <dir>;  compare: node test/gxa-scene.mjs <dir> <out.ppm>
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { GXRaster } from '../src/gx-raster.js';
const [dir, cmp] = process.argv.slice(2), W = 640, H = 480;
if (cmp) {
  const rd = (p) => { const b = readFileSync(p), m = b.toString('latin1', 0, 40).match(/^P6\s(\d+) (\d+)\s255\s/); return { w: +m[1], h: +m[2], d: b.subarray(m[0].length) }; };
  const a = rd(cmp), r = rd(dir + '/ref.ppm'), px = (i, x, y) => [...i.d.subarray((y * i.w + x) * 3, (y * i.w + x) * 3 + 3)], near = (p, q, t = 10) => p.every((v, k) => Math.abs(v - q[k]) <= t);
  let bad = 0, n = 0; const boxes = {}; // compare everything but the copied square; a pixel counts when it matches nothing in its 3x3 neighbourhood (edges); CMPR's in-between colours round differently, so that square gets more tolerance
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { if (x >= 440 && y >= 300) continue; n++; const p = px(a, x, y); let ok = false; for (let j = -1; j < 2 && !ok; j++) for (let i = -1; i < 2 && !ok; i++) ok = near(p, px(r, x + i, y + j), x >= 38 && x < 212 && y >= 258 && y < 432 ? 24 : 10); if (!ok) { bad++; const k = (x / 160 | 0) + ',' + (y / 160 | 0); boxes[k] = (boxes[k] ?? 0) + 1; } }
  // the copied square (460..620, 320..440) shows the left 320x240 of the screen as it was, at half size
  let cb = 0, cn = 0; for (let y = 324; y < 436; y += 4) for (let x = 464; x < 616; x += 4) { cn++; const sx = Math.round((x - 460) * 2), sy = Math.round((y - 320) * 2); let ok = false; for (let j = -2; j < 3 && !ok; j++) for (let i = -2; i < 3 && !ok; i++) ok = near(px(a, x, y), px(a, Math.max(0, sx + i), Math.max(0, sy + j)), 14); if (!ok) cb++; }
  const ok = a.w === W && a.h === H && bad / n < 0.002 && cb / cn < 0.03;
  console.log(`gxa scene: ${bad} of ${n} pixels differ from the reference ${JSON.stringify(boxes)}, screen copy ${cb}/${cn} differ: ${ok ? 'OK' : 'WRONG'}`); process.exit(ok ? 0 : 1);
}
mkdirSync(dir, { recursive: true });
const ram = Buffer.alloc(0x1800000), q = [], u8 = (...v) => q.push(...v.map((x) => x & 255)), u16 = (v) => u8(v >> 8, v), u32 = (v) => u8(v >>> 24, v >>> 16, v >>> 8, v), fb = Buffer.alloc(4), f = (v) => { fb.writeFloatBE(v); u8(...fb); };
const bp = (r, v) => { u8(0x61); u32(((r << 24) | (v & 0xffffff)) >>> 0); }, cp = (r, v) => { u8(8, r); u32(v); }, xf = (a, ...v) => { u8(0x10); u16(v.length - 1); u16(a); v.forEach(u32); }, xff = (a, ...v) => { u8(0x10); u16(v.length - 1); u16(a); v.forEach(f); };
// state: ortho 640x480, y down, identity matrix, one vertex colour channel, TEV = raster colour (or texture)
xff(0x101a, W / 2, -H / 2, 16777215, 342 + W / 2, 342 + H / 2, 16777215); u8(0x10); u16(6); u16(0x1020); f(2 / W); f(-1); f(-2 / H); f(1); f(-0.1); f(-1); u32(1);
xff(0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -5); xf(0x1018, 0x3cf3cf00, 0x00f3cf3c); cp(0x30, 0x3cf3cf00); cp(0x40, 0xf3cf3c);
xf(0x1009, 1); xf(0x100e, 1); xf(0x1010, 1); xf(0x100c, 0xffffffff);
bp(0x20, (342 << 12) | 342); bp(0x21, ((342 + W - 1) << 12) | (342 + H - 1)); bp(0x59, 0x2ac00 >> 0 | 171 | (171 << 10));
bp(0x40, 0); bp(0x41, 0x18); bp(0x43, 0x40); bp(0xf3, 0x3f0000); bp(0x4f, 0xff20); bp(0x50, 0x3060); bp(0x51, 0xffffff);
bp(0xf6, 4); bp(0xf7, 0xe); bp(0xf8, 0); bp(0xf9, 0xc);
xff(0xf0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0);
const raster = () => { bp(0x00, 0x10); xf(0x103f, 0); bp(0x28, 0); bp(0xc0, 0x08fffa); bp(0xc1, 0x08ffd0); };
const textured = () => { bp(0x00, 0x11); xf(0x103f, 1); xf(0x1040, 0x280); bp(0x28, 0x3c0 & ~0x380 | 0x40 | 0x380); bp(0xc0, 0x08fff8); bp(0xc1, 0x08ffc0); };
const texreg = (addr, w, h, fmt, linear = 0) => { bp(0x80, linear ? 0x90 : 0); bp(0x84, 0); bp(0x88, (fmt << 20) | ((h - 1) << 10) | (w - 1)); bp(0x94, addr >> 5); bp(0x30, w - 1); bp(0x31, h - 1); };
const vat = (idx) => { cp(0x50, idx ? (2 << 9) | (3 << 13) : (1 << 9) | (1 << 13)); cp(0x60, 0); cp(0x70, 1 | (4 << 1) | (1 << 13) | (5 << 14)); }, vatT = () => { cp(0x50, 1 << 9); cp(0x60, 1); cp(0x70, 1 | (4 << 1) | (1 << 21) | (4 << 22)); };
const quadT = (x, y, w, h) => { u8(0x80); u16(4); for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]]) { f(x + a * w); f(y + b * h); f(0); f(a); f(b); } };
// 1. clear by drawing: a gradient background, direct vertices
raster(); vat(false); u8(0x80); u16(4); for (const [x, y, c] of [[0, 0, 0x203060ff], [W, 0, 0x4060a0ff], [W, H, 0x80a0c0ff], [0, H, 0x102040ff]]) { f(x); f(y); f(0); u32(c); }
// 2. indexed positions (8 bit) and colours (16 bit) from arrays, placed by a matrix loaded from memory, in a display list
const PA = 0x100000, CA = 0x101000, MA = 0x102000, DL = 0x103000; [[0, -80], [80, 60], [-80, 60], [0, 90], [0, 20]].forEach(([x, y], k) => { ram.writeFloatBE(x, PA + 12 * k); ram.writeFloatBE(y, PA + 12 * k + 4); });
[0xff3020ff, 0x30ff40ff, 0x3050ffff, 0xffff30ff].forEach((c, k) => ram.writeUInt32BE(c, CA + 4 * (k + 300)));
[1, 0, 0, 120, 0, 1, 0, 110, 0, 0, 1, -5].forEach((v, k) => ram.writeFloatBE(v, MA + 48 * 3 + 4 * k)); cp(0xa0, PA); cp(0xb0, 12); cp(0xa2, CA); cp(0xb2, 4); cp(0xac, MA); cp(0xbc, 48);
u8(0x20); u16(3); u16((11 << 12) | 0); vat(true); const dl = [0x90, 0, 6]; for (const [p, c] of [[0, 300], [1, 301], [2, 302], [1, 301], [3, 303], [2, 302]]) dl.push(p, c >> 8, c & 255); while (dl.length & 31) dl.push(0); Buffer.from(dl).copy(ram, DL); u8(0x40); u32(DL); u32(dl.length);
xff(0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -5);
// 3. RGB565 texture, tiled 4x4 blocks
const T5 = 0x110000; for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) { const on = ((x >> 2) + (y >> 2)) & 1, v = on ? 0xfd20 : ((x << 11) | (y << 6)) & 0xffff; ram.writeUInt16BE(v, T5 + (((y >> 2) * 8 + (x >> 2)) * 16 + (y & 3) * 4 + (x & 3)) * 2); }
textured(); vatT(); texreg(T5, 32, 32, 4); quadT(260, 40, 160, 160);
// 4. C8 texture with an RGB565 palette loaded into TMEM; the same image again with another palette
const T8 = 0x112000, PL = 0x113000; for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) ram[T8 + ((y >> 2) * 4 + (x >> 3)) * 32 + (y & 3) * 8 + (x & 7)] = (x >> 2) + (y >> 2) * 8;
for (let k = 0; k < 256; k++) { ram.writeUInt16BE(((k & 31) << 11) | ((63 - (k & 63)) << 5) | 8, PL + 2 * k); ram.writeUInt16BE(((k & 63) << 5) | 31, PL + 0x200 + 2 * k); }
const pal = (a, slot) => { bp(0x64, a >> 5); bp(0x65, (16 << 10) | slot); bp(0x98, (1 << 10) | slot); };
pal(PL, 0x100); texreg(T8, 32, 32, 9); quadT(460, 40, 140, 70); pal(PL + 0x200, 0x100); quadT(460, 130, 140, 70);
// 5. CMPR texture, bilinear
const TC = 0x114000; for (let b = 0; b < 32; b++) { ram.writeUInt16BE(b & 1 ? 0xf81f : 0x07ff, TC + 8 * b); ram.writeUInt16BE(0x0010, TC + 8 * b + 2); ram.writeUInt32BE(0x1b1be4e4, TC + 8 * b + 4); } texreg(TC, 32, 32, 14); quadT(40, 260, 170, 170);
// 6. the texture memory changes between two draws (after an invalidate): the second quad must show the new contents
texreg(T5, 32, 32, 4); quadT(240, 270, 80, 80); bp(0x66, 0x1000); texreg(T5 + 0x800, 32, 32, 4); for (let k = 0; k < 1024; k++) ram.writeUInt16BE(k & 64 ? 0x07e0 : 0x001f, T5 + 0x800 + 2 * k); quadT(330, 270, 80, 80);
// 7. copy the left half of the screen to a texture and draw it at half size
const TX = 0x120000; bp(0x49, 0); bp(0x4a, ((240 - 1) << 10) | (320 - 1)); bp(0x4b, TX >> 5); bp(0x4d, 160); bp(0x52, (4 << 4) | 3); texreg(TX, 320, 240, 4); quadT(460, 320, 160, 120);
bp(0x49, 0); bp(0x4a, ((H - 1) << 10) | (W - 1)); bp(0x4b, 0x600000 >> 5); bp(0x4d, W / 16); bp(0x52, 0x4803);
const st = Buffer.alloc(0x4c00); writeFileSync(dir + '/ram.bin', ram); writeFileSync(dir + '/gxstate.bin', st); writeFileSync(dir + '/fifo.bin', Buffer.from(q));
const g = new GXRaster(new Uint8Array(ram), new Uint8Array(st)); g.run(new Uint8Array(q)); const fr = g.frames[0], o = Buffer.alloc(W * H * 3); for (let k = 0; k < W * H; k++) for (let c = 0; c < 3; c++) o[3 * k + c] = fr.img[4 * k + c];
writeFileSync(dir + '/ref.ppm', Buffer.concat([Buffer.from(`P6\n${W} ${H}\n255\n`), o])); console.log(g.stats, fr.w, fr.h, g.log.slice(0, 4));
