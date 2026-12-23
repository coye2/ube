// Finds the game's button pictures on the disc and lists their names, as HD texture packs name them (tex1_WxH_hash[_palettehash]_format),
// so view.dll can show our own icons (native/icons/) instead. No game picture is written anywhere.
// usage: node tools/icons.mjs <disc> <out dir>   -> <out>/buttons.txt ("<GameCube button> <f|m|w> <name>") and a copy of the icons
import { readdirSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDisc } from '../src/disc.js';
import { listFst } from '../src/export.js';
import { openImage, rarc } from './gcdisc.mjs';

const M = (1n << 64n) - 1n, P1 = 0x9e3779b185ebca87n, P2 = 0xc2b2ae3d27d4eb4fn, P3 = 0x165667b19e3779f9n, P4 = 0x85ebca77c2b2ae63n, P5 = 0x27d4eb2f165667c5n;
const rotl = (x, r) => ((x << r) | (x >> (64n - r))) & M, round = (a, v) => (rotl((a + v * P2) & M, 31n) * P1) & M;
export function xxh64(b) {
  b = Buffer.from(b.buffer, b.byteOffset, b.length); let p = 0, h; const n = b.length;
  if (n >= 32) {
    let v = [(P1 + P2) & M, P2, 0n, (M + 1n - P1) & M];
    for (; p + 32 <= n; p += 32) v = v.map((a, k) => round(a, b.readBigUInt64LE(p + 8 * k)));
    h = (rotl(v[0], 1n) + rotl(v[1], 7n) + rotl(v[2], 12n) + rotl(v[3], 18n)) & M; for (const a of v) h = ((h ^ round(0n, a)) * P1 + P4) & M;
  } else h = P5;
  h = (h + BigInt(n)) & M;
  for (; p + 8 <= n; p += 8) h = (rotl(h ^ round(0n, b.readBigUInt64LE(p)), 27n) * P1 + P4) & M;
  if (p + 4 <= n) { h = (rotl(h ^ ((BigInt(b.readUInt32LE(p)) * P1) & M), 23n) * P2 + P3) & M; p += 4; }
  for (; p < n; p++) h = (rotl(h ^ ((BigInt(b[p]) * P5) & M), 11n) * P1) & M;
  h = ((h ^ (h >> 33n)) * P2) & M; h = ((h ^ (h >> 29n)) * P3) & M; return h ^ (h >> 32n);
}
const hex = (x) => x.toString(16).padStart(16, '0');
const BPP = { 0: [4, 8, 8], 1: [8, 8, 4], 2: [8, 8, 4], 3: [16, 4, 4], 4: [16, 4, 4], 5: [16, 4, 4], 6: [32, 4, 4], 8: [4, 8, 8], 9: [8, 8, 4], 10: [16, 4, 4], 14: [4, 8, 8] };
export function bti(b) {
  const fmt = b[0], w = b.readUInt16BE(2), h = b.readUInt16BE(4), at = b.readUInt32BE(0x1c), mips = b[0x18], [bpp, bw, bh] = BPP[fmt] ?? [0, 1, 1];
  const size = Math.ceil(w / bw) * bw * Math.ceil(h / bh) * bh * bpp / 8, data = b.subarray(at, at + size), ci = fmt >= 8 && fmt <= 10; let tl = '';
  if (ci) {                                            // Dolphin hashes only the used range of the palette
    let lo = 65535, hi = 0; const see = (v) => { lo = Math.min(lo, v); hi = Math.max(hi, v); };
    for (let k = 0; k < size; k++) if (fmt === 8) { see(data[k] >> 4); see(data[k] & 15); } else if (fmt === 9) see(data[k]); else if (!(k & 1)) see(data.readUInt16BE(k) & 0x3fff);
    const p = b.readUInt32BE(0x0c); tl = '_' + hex(xxh64(b.subarray(p + 2 * lo, p + 2 * (hi + 1))));
  }
  // share of the picture that is not empty, as a box (intensity formats and 5A3/CMPR by eye: any nonzero texel)
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  if (bpp <= 16) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const blk = Math.floor(y / bh) * Math.ceil(w / bw) + Math.floor(x / bw), i = (y % bh) * bw + (x % bw), o = blk * bw * bh * bpp / 8;
    const v = bpp === 4 ? (data[o + (i >> 1)] >> (i & 1 ? 0 : 4)) & 15 : bpp === 8 ? (fmt === 2 ? data[o + i] >> 4 : data[o + i]) : data[o + 2 * i];
    if (v > (bpp === 8 && fmt !== 2 ? 24 : 1)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  }
  return { fmt, w, h, mips, box: [x0, y0, x1, y1], name: `tex1_${w}x${h}${mips > 1 ? '_m' : ''}_${hex(xxh64(data))}${tl}_${fmt}` };
}
// the game's picture -> the GameCube button it stands for and how it is drawn: f = whole button, m = bare letter, w = wide shoulder button
export const ICONS = { font_00: 'a f', font_01: 'b f', font_02: 'x f', font_03: 'y f', font_04: 'l f', font_05: 'r f', font_06: 'z f', font_08: 'dpad f', font_08_2: 'dpad f', font_08_up: 'up f', font_09: 'cstick f', font_09_02: 'cstick f', c_stick: 'cstick f',
  font_07_01: 'stick f', font_07_02: 'stick f', font_12: 'a f', ba_a: 'a m', ba_b: 'b m', ba_x: 'x m', ba_y: 'y m', ba_r: 'r m', ba_s: 'start m', ba_base_z: 'z w' };
export async function buttonPictures(disc) {
  const img = openImage(disc), d = await openDisc(img.slice, img.size), h = Buffer.from(await d.read(0x424, 0x42c)), off = h.readUInt32BE(0), out = [];
  for (const f of listFst(await d.read(off, off + h.readUInt32BE(4)))) if (/\/msg\/[^/]*\.arc$/i.test('/' + f.path)) {
    let files; try { files = rarc(await d.read(f.offset, f.offset + f.size)); } catch { continue; }
    for (const [n, b] of files) if (/^(font_\d|ba_|c_stick|cross_button|.*_button)/i.test(n) && /\.bti$/i.test(n)) try { out.push({ arc: f.path.split('/').pop(), file: n.replace(/\.bti$/i, '').toLowerCase(), ...bti(Buffer.from(b)) }); } catch (e) { out.push({ arc: f.path, file: n, name: 'unreadable: ' + e.message }); }
  }
  return out;
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [disc, out] = process.argv.slice(2), seen = new Set(), lines = [];
  for (const p of await buttonPictures(disc)) if (ICONS[p.file] && !seen.has(p.name)) { seen.add(p.name); lines.push(`${ICONS[p.file]} ${p.name}`); }
  mkdirSync(out, { recursive: true }); writeFileSync(join(out, 'buttons.txt'), lines.join('\n') + '\n');
  const art = fileURLToPath(new URL('../native/icons/', import.meta.url)); for (const f of readdirSync(art)) copyFileSync(join(art, f), join(out, f));
  console.log(`${lines.length} button pictures`);
}
