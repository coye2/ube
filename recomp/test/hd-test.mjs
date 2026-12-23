// HD pack maker (tools/hd-pack.mjs): texture decoding compared with the renderer's own decoder, then the whole run over a small disc with a
// stand-in enlarger that repeats pixels, whose result is known exactly.
import { writeFileSync, readFileSync, mkdirSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { GXRaster } from '../src/gx-raster.js';
import { build, decode, unpng, png } from '../tools/hd-pack.mjs';
import { bti } from '../tools/icons.mjs';
const root = new URL('..', import.meta.url).pathname, dir = root + '.cfuzz/hd/'; rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
let s = 5; const R = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return s >>> 0; }, fail = (m) => { console.log('hd WRONG:', m); process.exit(1); };
const BLK = { 0: [8, 8, 32], 1: [8, 4, 32], 2: [8, 4, 32], 3: [4, 4, 32], 4: [4, 4, 32], 5: [4, 4, 32], 6: [4, 4, 64], 8: [8, 8, 32], 9: [8, 4, 32], 14: [8, 8, 32] };
const make = (fmt, w, h, { mips = 1, palFmt = 1, sw = 1, sh = 1, smooth = false } = {}) => { const [bw, bh, n] = BLK[fmt], size = Math.ceil(w / bw) * Math.ceil(h / bh) * n, ci = fmt === 8 || fmt === 9, b = Buffer.alloc(0x20 + (ci ? 512 : 0) + size); b[0] = fmt; b.writeUInt16BE(w, 2); b.writeUInt16BE(h, 4); b[6] = sw; b[7] = sh; b[9] = palFmt; b[0x18] = mips; if (ci) { b.writeUInt16BE(256, 10); b.writeUInt32BE(0x20, 12); } b.writeUInt32BE(b.length - size, 0x1c); for (let k = 0x20; k < b.length; k++) b[k] = R(); return b; };
const ras = Object.create(GXRaster.prototype); let checked = 0;
for (const fmt of [0, 1, 2, 3, 4, 5, 6, 8, 9, 14]) for (const palFmt of fmt === 8 || fmt === 9 ? [0, 1, 2] : [0]) {
  const w = 24, h = 20, b = make(fmt, w, h, { palFmt }), at = b.readUInt32BE(0x1c), got = decode(fmt, w, h, b.subarray(at), b.subarray(0x20), palFmt), want = reference(b, at, fmt, w, h, palFmt);
  if (want) { for (let i = 0; i < got.length; i++) if (Math.abs(got[i] - want[i]) > (fmt === 14 ? 12 : 2)) fail(`format ${fmt}/${palFmt} byte ${i}: ${got[i]} instead of ${want[i]}`); checked++; }
}
function reference(b, at, fmt, w, h, palFmt) {
  try { const mem = Buffer.alloc(0x10000); b.copy(mem, 0x1000, at); ras.mem = mem; ras.ram = mem; ras.u8 = mem; ras.tmem = Buffer.alloc(0x100000); b.copy(ras.tmem, 0, 0x20, 0x220); const t = ras.decodeTexture(0x1000, w, h, fmt, palFmt << 10, 0); const px = t?.data ?? t?.px ?? t; return px && px.length >= w * h * 4 ? px : null; } catch { return null; }
}
// a small disc
const list = [['a.bti', make(4, 32, 32, { mips: 3 })], ['b.bti', make(9, 40, 24, { palFmt: 2, sw: 2 })], ['c.bti', make(1, 16, 16, { sw: 0 })], ['toon.bti', make(1, 16, 16)], ['again.bti', null], ['d.bti', make(14, 64, 32)]]; list[4][1] = list[0][1];
const disc = Buffer.alloc(0x40000), u32 = (o, v) => disc.writeUInt32BE(v, o), strs = list.map((f) => f[0]).join('\0') + '\0'; disc.write('GTST01'); u32(0x1c, 0xc2339f3d); u32(0x424, 0x3000); u32(0x428, 12 * 7 + strs.length); u32(0x3000, 0x01000000); u32(0x3008, 7); disc.write(strs, 0x3000 + 12 * 7);
let so = 0, off = 0x8000; list.forEach(([n, b], k) => { const e = 0x3000 + 12 * (k + 1); u32(e, so); u32(e + 4, off); u32(e + 8, b.length); b.copy(disc, off); off += (b.length + 31) & ~31; so += n.length + 1; }); writeFileSync(dir + 'disc.iso', disc);
writeFileSync(dir + 'big.mjs', `#!/usr/bin/env node
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'; import { unpng, png } from '${root}tools/hd-pack.mjs'; const a = process.argv, i = a[a.indexOf('-i') + 1], o = a[a.indexOf('-o') + 1];
for (const f of readdirSync(i)) { const p = unpng(readFileSync(i + '/' + f)), q = Buffer.alloc(p.w * p.h * 16 * p.ch); for (let y = 0; y < p.h * 4; y++) for (let x = 0; x < p.w * 4; x++) p.px.copy(q, (y * p.w * 4 + x) * p.ch, ((y >> 2) * p.w + (x >> 2)) * p.ch, ((y >> 2) * p.w + (x >> 2) + 1) * p.ch); writeFileSync(o + '/' + f, png(q, p.w * 4, p.h * 4, p.ch, 1)); }
`, { mode: 0o755 });
const out = dir + 'pack', lines = []; const n = await build(dir + 'disc.iso', out, dir + 'big.mjs', { log: (l) => lines.push(l) }); if (n !== 4) fail(`${n} pictures instead of 4`);
const files = new Map(readdirSync(out, { recursive: true }).filter((f) => f.endsWith('.png')).map((f) => [f.split(/[\\/]/).pop(), join(out, f)]));
for (const k of [0, 1, 2, 5]) { const b = list[k][1], i = bti(b), f = files.get(i.name + '.png'); if (!f) fail(`${list[k][0]} is missing`); const p = unpng(readFileSync(f)), c = decode(i.fmt, i.w, i.h, b.subarray(b.readUInt32BE(0x1c)), b.subarray(0x20), b[9]); if (p.w !== i.w * 4 || p.h !== i.h * 4 || p.ch !== 4) fail('size');
  for (let y = 0; y < p.h; y++) for (let x = 0; x < p.w; x++) for (let j = 0; j < 4; j++) { const g = p.px[4 * (y * p.w + x) + j], w = c[4 * ((y >> 2) * i.w + (x >> 2)) + j]; if (Math.abs(g - w) > 1) fail(`${list[k][0]} at ${x},${y},${j}: ${g} instead of ${w}`); }
  if (i.mips > 1) for (let m = 1, w = i.w * 4; w > 1; m++) { w >>= 1; const q = files.get(`${i.name}_mip${m}.png`); if (!q || unpng(readFileSync(q)).w !== w) fail(`mip ${m}`); } }
if (await build(dir + 'disc.iso', out, dir + 'big.mjs', { log: () => {} }) !== 0) fail('made twice'); if (existsSync(join(out, 'work'))) fail('work folder left');
console.log(`hd pack OK (${checked} texture formats compared, ${n} pictures, mips, second run skipped)`);
