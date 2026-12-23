// Makes an HD texture pack from the player's own disc: every texture is enlarged four times with Real-ESRGAN (BSD-3-Clause,
// github.com/xinntao/Real-ESRGAN, model realesr-animevideov3, made for flat cartoon art) and named as Dolphin packs are, so it fits every
// region. Everything stays on this PC; nothing in the pack may be shared, as it is made from the game's pictures.
// usage: node tools/hd-pack.mjs <disc> <out dir> <realesrgan-ncnn-vulkan> [--limit N]
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDisc } from '../src/disc.js';
import { listFst } from '../src/export.js';
import { openImage, rarc, yaz0 } from './gcdisc.mjs';
import { bti } from './icons.mjs';

export const VERSION = 1; const PAD = 8, SHEET = 1024, S = 4;

/* ---- PNG ---- */
const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
export function png(px, w, h, ch, level = 6) {
  const stride = w * ch, raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0, o = 0; y < h; y++) {
    raw[o++] = y ? 4 : 1;                                                    // Paeth (Sub in the first row)
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x, a = x >= ch ? px[i - ch] : 0, b = y ? px[i - stride] : 0, c = x >= ch && y ? px[i - stride - ch] : 0; let p = a;
      if (y) { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      raw[o++] = px[i] - p;
    }
  }
  const chunk = (t, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(t, 4, 'latin1'); d.copy(b, 8); b.writeUInt32BE(crc(b.subarray(4, 8 + d.length)), 8 + d.length); return b; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = ch === 4 ? 6 : 2;
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0))]);
}
export function unpng(b) {
  let p = 8, w, h, ch; const parts = [];
  while (p < b.length) { const n = b.readUInt32BE(p), t = b.toString('latin1', p + 4, p + 8), d = b.subarray(p + 8, p + 8 + n); if (t === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); ch = { 2: 3, 6: 4 }[d[9]]; if (!ch || d[8] !== 8 || d[12]) throw new Error('unexpected PNG kind'); } else if (t === 'IDAT') parts.push(d); p += 12 + n; }
  const raw = inflateSync(Buffer.concat(parts)), stride = w * ch, px = Buffer.alloc(stride * h);
  for (let y = 0, o = 0; y < h; y++) {
    const f = raw[o++];
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x, a = x >= ch ? px[i - ch] : 0, u = y ? px[i - stride] : 0, c = x >= ch && y ? px[i - stride - ch] : 0; let q = 0;
      if (f === 1) q = a; else if (f === 2) q = u; else if (f === 3) q = (a + u) >> 1; else if (f === 4) { const pa = Math.abs(u - c), pb = Math.abs(a - c), pc = Math.abs(a + u - 2 * c); q = pa <= pb && pa <= pc ? a : pb <= pc ? u : c; }
      px[i] = raw[o++] + q;
    }
  }
  return { w, h, ch, px };
}

/* ---- GameCube textures -> RGBA ---- */
const c565 = (v) => [(v >> 11) * 255 / 31, (v >> 5 & 63) * 255 / 63, (v & 31) * 255 / 31, 255], c5a3 = (v) => v & 0x8000 ? [(v >> 10 & 31) * 255 / 31, (v >> 5 & 31) * 255 / 31, (v & 31) * 255 / 31, 255] : [(v >> 8 & 15) * 17, (v >> 4 & 15) * 17, (v & 15) * 17, (v >> 12 & 7) * 255 / 7], cia8 = (v) => [v & 255, v & 255, v & 255, v >> 8];
export function decode(fmt, w, h, d, pal, palFmt) {
  const out = Buffer.alloc(w * h * 4), u16 = (o) => d[o] << 8 | d[o + 1], pc = [cia8, c565, c5a3][palFmt] ?? cia8, set = (x, y, c) => { if (x < w && y < h) { const i = 4 * (y * w + x); for (let k = 0; k < 4; k++) out[i + k] = Math.round(c[k]); } }, P = (i) => pc(pal[2 * i] << 8 | pal[2 * i + 1]);
  const [bw, bh, bytes] = { 0: [8, 8, 32], 1: [8, 4, 32], 2: [8, 4, 32], 3: [4, 4, 32], 4: [4, 4, 32], 5: [4, 4, 32], 6: [4, 4, 64], 8: [8, 8, 32], 9: [8, 4, 32], 10: [4, 4, 32], 14: [8, 8, 32] }[fmt]; let o = 0;
  for (let by = 0; by < h; by += bh) for (let bx = 0; bx < w; bx += bw, o += bytes) {
    if (fmt === 14) { for (let s = 0; s < 4; s++) { const q = o + 8 * s, a = u16(q), b = u16(q + 2), A = c565(a), B = c565(b), mix = (m, n, t) => m.map((v, k) => (v * (t - n) + B[k] * n) / t);
      const cs = a > b ? [A, B, A.map((v, k) => (5 * v + 3 * B[k]) / 8), A.map((v, k) => (3 * v + 5 * B[k]) / 8)] : [A, B, A.map((v, k) => (v + B[k]) / 2), [...A.map((v, k) => (v + B[k]) / 2).slice(0, 3), 0]];
      for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) set(bx + (s & 1) * 4 + x, by + (s >> 1) * 4 + y, cs[d[q + 4 + y] >> (6 - 2 * x) & 3]); } continue; }
    for (let y = 0, i = 0; y < bh; y++) for (let x = 0; x < bw; x++, i++) {
      let c; const n4 = () => d[o + (i >> 1)] >> (i & 1 ? 0 : 4) & 15;
      switch (fmt) { case 0: { const v = n4() * 17; c = [v, v, v, v]; break; } case 1: { const v = d[o + i]; c = [v, v, v, v]; break; } case 2: { const v = d[o + i], l = (v & 15) * 17; c = [l, l, l, (v >> 4) * 17]; break; } case 3: c = cia8(u16(o + 2 * i)); break; case 4: c = c565(u16(o + 2 * i)); break; case 5: c = c5a3(u16(o + 2 * i)); break;
        case 6: c = [d[o + 2 * i + 1], d[o + 32 + 2 * i], d[o + 33 + 2 * i], d[o + 2 * i]]; break; case 8: c = P(n4()); break; case 9: c = P(d[o + i]); break; default: c = P(u16(o + 2 * i) & 0x3fff); }
      set(bx + x, by + y, c);
    }
  }
  return out;
}

/* ---- finding them: .bti files, textures inside models (TEX1), font sheets (GLY1), in archives inside archives ---- */
const SKIP = /toon|indirect|(^|_)ind(\d|_|$)|ramp|(^|_)lut/i;               // lookup tables, not pictures
export function* texturesIn(name, b, depth = 0) {
  b = Buffer.from(yaz0(b)); const tag = b.toString('latin1', 0, 4);
  if (tag === 'RARC') { if (depth < 4) for (const [n, f] of rarc(b)) yield* texturesIn(n, f, depth + 1); return; }
  if (tag === 'J3D1' || tag === 'J3D2') {
    for (let p = 0x20; p + 8 <= b.length;) { const t = b.toString('latin1', p, p + 4), n = b.readUInt32BE(p + 4); if (n < 8) break;
      if (t === 'TEX1') { const count = b.readUInt16BE(p + 8), heads = p + b.readUInt32BE(p + 0xc), names = p + b.readUInt32BE(p + 0x10);
        for (let k = 0; k < count; k++) { const s = names + b.readUInt16BE(names + 4 + 4 * k + 2); yield { name: b.toString('latin1', s, b.indexOf(0, s)), b: b.subarray(heads + 0x20 * k) }; } }
      p += n; }
    return;
  }
  if (b.toString('latin1', 0, 8) === 'FONTbfn1') {                          // letters: every sheet of glyphs is one texture
    for (let p = 0x20; p + 0x20 <= b.length;) { const n = b.readUInt32BE(p + 4); if (n < 8) break;
      if (b.toString('latin1', p, p + 4) === 'GLY1') { const size = b.readUInt32BE(p + 0x10); for (let k = 0; size && 0x20 + (k + 1) * size <= n; k++) { const h = Buffer.alloc(0x20 + size); h[0] = b.readUInt16BE(p + 0x14); h[1] = 1; h.writeUInt16BE(b.readUInt16BE(p + 0x1a), 2); h.writeUInt16BE(b.readUInt16BE(p + 0x1c), 4); h[0x18] = 1; h.writeUInt32BE(0x20, 0x1c); b.copy(h, 0x20, p + 0x20 + k * size); yield { name: 'font', b: h }; } }
      p += n; }
    return;
  }
  if (/\.bti$/i.test(name) && b.length > 0x20) yield { name: name.replace(/\.bti$/i, ''), b };
}
export function info(t) {                                                     // the same key the renderer looks up, plus the pixels
  const b = t.b, k = bti(b), at = b.readUInt32BE(0x1c), sw = b[6], sh = b[7];
  if (!k.w || !k.h || k.w > 1024 || k.h > 1024 || at + 32 > b.length || !/^tex1_/.test(k.name)) return null;
  const pal = b.readUInt32BE(0x0c); return { name: k.name, w: k.w, h: k.h, mips: k.mips, sw, sh, px: () => decode(k.fmt, k.w, k.h, b.subarray(at), b.subarray(pal), b[9]), fmt: k.fmt };
}

/* ---- sheets: many small textures per picture, each with its own surroundings (repeated, mirrored or held, as the game samples it) ---- */
const wrap = (i, n, m) => { if (m === 1) return ((i % n) + n) % n; if (m === 2) { const j = ((i % (2 * n)) + 2 * n) % (2 * n); return j < n ? j : 2 * n - 1 - j; } return i < 0 ? 0 : i >= n ? n - 1 : i; };
export function sheets(list) {
  const items = [...list].sort((a, b) => b.h - a.h || b.w - a.w), out = []; let s = null;
  for (const t of items) {
    const w = t.w + 2 * PAD, h = t.h + 2 * PAD, W = Math.max(SHEET, w);
    if (s && s.x + w > s.w) { s.x = 0; s.y += s.row; s.row = 0; }
    if (!s || w > s.w || s.y + h > Math.max(SHEET, s.first)) { s = { w: W, x: 0, y: 0, row: 0, first: h, items: [] }; out.push(s); }
    s.items.push({ t, x: s.x, y: s.y }); s.x += w; s.row = Math.max(s.row, h); s.h = Math.max(s.h ?? 0, s.y + s.row);
  }
  return out;
}
export function draw(s, alpha) {
  const px = Buffer.alloc(s.w * s.h * 3, 128);
  for (const { t, x, y } of s.items) { const c = t.rgba; for (let j = -PAD; j < t.h + PAD; j++) for (let i = -PAD; i < t.w + PAD; i++) { const a = 4 * (wrap(j, t.h, t.sh) * t.w + wrap(i, t.w, t.sw)), o = 3 * ((y + PAD + j) * s.w + x + PAD + i); for (let k = 0; k < 3; k++) px[o + k] = c[a + (alpha ? 3 : k)]; } }
  return px;
}
// enlarged channel data of one texture, with its average kept exactly as in the original: the enlarger may shift colours a little
function lift(big, bw, x0, y0, t, ch, src, off) {
  const w = t.w, h = t.h, W = w * S, H = h * S, n = src.length, err = new Float32Array(w * h * n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let k = 0; k < n; k++) { let sum = 0; for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) sum += big[ch * ((y0 + y * S + j) * bw + x0 + x * S + i) + src[k]]; err[n * (y * w + x) + k] = t.rgba[4 * (y * w + x) + off[k]] - sum / (S * S); }
  for (let y = 0; y < H; y++) { const fy = (y + 0.5) / S - 0.5, y1 = Math.floor(fy), ty = fy - y1, ya = wrap(y1, h, t.sh) * w, yb = wrap(y1 + 1, h, t.sh) * w;
    for (let x = 0; x < W; x++) { const fx = (x + 0.5) / S - 0.5, x1 = Math.floor(fx), tx = fx - x1, xa = wrap(x1, w, t.sw), xb = wrap(x1 + 1, w, t.sw), o = 4 * (y * W + x), g = ch * ((y0 + y) * bw + x0 + x);
      for (let k = 0; k < n; k++) { const e = (err[n * (ya + xa) + k] * (1 - tx) + err[n * (ya + xb) + k] * tx) * (1 - ty) + (err[n * (yb + xa) + k] * (1 - tx) + err[n * (yb + xb) + k] * tx) * ty, v = big[g + src[k]] + e; t.out[o + off[k]] = v < 0 ? 0 : v > 255 ? 255 : v + 0.5; } } }
}
const half = (px, w, h) => { const W = Math.max(1, w >> 1), H = Math.max(1, h >> 1), o = Buffer.alloc(W * H * 4); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const x2 = Math.min(w - 1, 2 * x + 1), y2 = Math.min(h - 1, 2 * y + 1), p = [4 * (2 * y * w + 2 * x), 4 * (2 * y * w + x2), 4 * (y2 * w + 2 * x), 4 * (y2 * w + x2)]; for (let k = 0; k < 4; k++) o[4 * (y * W + x) + k] = (px[p[0] + k] + px[p[1] + k] + px[p[2] + k] + px[p[3] + k] + 2) >> 2; } return [o, W, H]; };
export function finish(s, colour, alpha, out) {
  let n = 0;
  for (const { t, x, y } of s.items) {
    t.out = Buffer.alloc(t.w * S * t.h * S * 4, 255); const X = (x + PAD) * S, Y = (y + PAD) * S;
    lift(colour.px, colour.w, X, Y, t, colour.ch, [0, 1, 2], [0, 1, 2]); if (t.fmt < 2) for (let i = 0; i < t.out.length; i += 4) t.out[i + 3] = t.out[i]; else if (t.hasAlpha) lift(alpha.px, alpha.w, X, Y, t, alpha.ch, [0], [3]);
    const save = (name, px) => { let [p, w, h] = [px, t.w * S, t.h * S]; const dir = join(out, name.split('_').find((q) => /^[0-9a-f]{16}$/.test(q)).slice(0, 2)); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, name + '.png'), png(p, w, h, 4));
      if (t.mips > 1) for (let m = 1; w > 1 || h > 1; m++) { [p, w, h] = half(p, w, h); writeFileSync(join(dir, `${name}_mip${m}.png`), png(p, w, h, 4)); } };
    if (t.name2) { const o = t.out, a = Buffer.alloc(o.length), b = Buffer.alloc(o.length); for (let i = 0; i < o.length; i += 4) { a[i] = a[i + 1] = a[i + 2] = o[i]; a[i + 3] = o[i + 3]; b[i] = b[i + 1] = b[i + 2] = o[i + 2]; b[i + 3] = o[i + 1]; } save(t.name2, b); save(t.name, a); } else save(t.name, t.out);
    t.out = null; n++;
  }
  return n;
}
if (!isMainThread && workerData?.hdpack) parentPort.on('message', ({ s, files, out }) => { for (const i of s.items) i.t.rgba = Buffer.from(i.t.rgba); const n = finish(s, unpng(readFileSync(files[0])), files[1] ? unpng(readFileSync(files[1])) : null, out); for (const f of files) if (f) rmSync(f, { force: true }); parentPort.postMessage(n); });

// Volcano Island's .ttl files (Blue Tongue's Toshi engine): one section with a list of 0x34-byte entries: kind, name, width, height, 0, data,
// data size, palette, end or second palette, colours, 2, further mips, size. A palette of 8-bit colour comes as two IA8 palettes, alpha + red
// and green + blue; the game draws with both and joins them, so such a texture needs two pictures.
const TOSHI = { 0x307: [6], 0x308: [14], 0x30b: [8, 1], 0x30c: [8, 2], 0x30d: [8, 0], 0x30e: [9, 1], 0x30f: [9, 2], 0x310: [9, 0] };
export function* toshi(x) {
  let s = null; for (let p = 12; p + 8 <= x.length;) { const t = x.toString('latin1', p, p + 4), n = x.readUInt32BE(p + 4); if (t === 'TCES') { s = x.subarray(p + 8, p + 8 + n); break; } p += 8 + n; }
  if (!s || !x.includes('TTL\0', Math.max(0, x.length - 4096), 'latin1')) return; const n = s.readUInt32BE(0), at = s.readUInt32BE(4); if (n > 2000 || at + n * 0x34 > s.length) return;
  for (let k = 0; k < n; k++) {
    const e = Array.from({ length: 13 }, (_, i) => s.readUInt32BE(at + 0x34 * k + 4 * i)), f = TOSHI[e[0]]; if (!f || e[2] > 1024 || e[3] > 1024 || e[5] + e[6] > s.length) continue;
    const make = (pal) => { const np = f.length > 1 ? e[9] : 0, o = 0x20 + ((np * 2 + 31) & ~31), b = Buffer.alloc(o + e[6]); b[0] = f[0]; b[1] = 1; b.writeUInt16BE(e[2], 2); b.writeUInt16BE(e[3], 4); b[6] = b[7] = 1; b[9] = f[1] ?? 0; b.writeUInt16BE(np, 0xa); b.writeUInt32BE(0x20, 0xc); b[0x18] = e[11] + 1; b.writeUInt32BE(o, 0x1c); if (np) s.copy(b, 0x20, pal, pal + np * 2); s.copy(b, o, e[5], e[5] + e[6]); return b; };
    yield { name: '', label: s.toString('latin1', e[1], s.indexOf(0, e[1])), b: make(e[7]), b2: f[1] === 0 ? make(e[8]) : null };
  }
}
// textures the game itself has shown (game.exe --seen), for games whose files are not understood
export function* seenIn(file) { const b = readFileSync(file); for (let p = 0; p + 0x24 <= b.length;) { const n = b.readUInt32BE(p); if (n < 0x20 || p + 4 + n > b.length) break; yield { name: '', b: b.subarray(p + 4, p + 4 + n) }; p += 4 + n; } }
export async function build(disc, out, tool, { limit = Infinity, seenFile = null, log = console.log } = {}) {
  const t0 = Date.now(), sec = () => ((Date.now() - t0) / 1000).toFixed(0), mark = join(out, 'done.txt'), img = openImage(disc), d = await openDisc(img.slice, img.size), id = Buffer.from(await d.read(0, 6)).toString('latin1'), version = id === 'GU6E78' ? 2 : VERSION;
  if (!seenFile && existsSync(mark) && readFileSync(mark, 'utf8').startsWith(`${version} ${id} `)) { log(`already made: ${readFileSync(mark, 'utf8').trim()}`); return 0; }
  if (seenFile && existsSync(mark) && !readFileSync(mark, 'utf8').startsWith(`${version} ${id} `)) rmSync(out, { recursive: true, force: true });   // made by an older version
  const h = Buffer.from(await d.read(0x424, 0x42c)), off = h.readUInt32BE(0), all = new Map(); let seen = 0, bad = 0, old = 0; const have = (n) => seenFile && existsSync(join(out, n.split('_').find((p) => /^[0-9a-f]{16}$/.test(p)).slice(0, 2), n + '.png'));
  const add = (t) => {
    seen++; if (SKIP.test(t.name)) return; let k; try { k = info(t); } catch { bad++; return; } let j = t.b2 && k ? info({ b: t.b2 }) : null; if (j && j.name === k.name) j = null; if (j && !all.has(j.name)) all.set(j.name, null);     // the second picture of a pair is not one of its own
    if (!k || all.has(k.name) || k.w < 8 || k.h < 8 || all.size >= limit) return; if (have(k.name)) { old++; return; }
    const rgba = k.px(); delete k.px; if (j) { const q = j.px(); k.name2 = j.name; for (let i = 0; i < rgba.length; i += 4) { rgba[i + 1] = q[i + 3]; rgba[i + 2] = q[i]; } }
    let a = false, flat = true; for (let i = 0; i < rgba.length; i += 4) { if (rgba[i + 3] < 255) a = true; if (flat && rgba.compare(rgba, 0, 4, i, i + 4)) flat = false; } if (flat) return; all.set(k.name, { ...k, rgba, hasAlpha: a });
  };
  if (id === 'GU6E78') for (const f of listFst(await d.read(off, off + h.readUInt32BE(4)))) if (/\.(ttl|trb)$/i.test(f.path)) try { for (const t of toshi(Buffer.from(await d.read(f.offset, f.offset + f.size)))) try { add(t); } catch { bad++; } } catch { bad++; }
  if (!seenFile) for (const f of listFst(await d.read(off, off + h.readUInt32BE(4)))) {
    if (!/\.(arc|bti|bmd|bdl|szs|bfn)$/i.test(f.path) || all.size >= limit) continue;
    try { for (const t of texturesIn(f.path.split('/').pop(), await d.read(f.offset, f.offset + f.size))) add(t); } catch { bad++; }
  }
  if (seenFile && existsSync(seenFile)) for (const t of seenIn(seenFile)) try { add(t); } catch { bad++; }
  const list = [...all.values()].filter(Boolean), ss = sheets(list); log(`${list.length} different pictures of ${seen} textures (${bad} unreadable), ${ss.length} sheets, ${sec()} s`);
  if (seenFile) log(`${old} already made; ${(list.reduce((n, t) => n + t.w * t.h, 0) / 1e6).toFixed(2)} million pixels to enlarge`); if (seenFile && !list.length) return 0;
  const tmp = join(out, 'work'), a = join(tmp, 'in'), b = join(tmp, 'out'); rmSync(tmp, { recursive: true, force: true }); mkdirSync(a, { recursive: true }); mkdirSync(b, { recursive: true });
  ss.forEach((s, k) => { const n = String(k).padStart(4, '0'); writeFileSync(join(a, `${n}c.png`), png(draw(s, false), s.w, s.h, 3, 1)); s.alpha = s.items.some((i) => i.t.hasAlpha && i.t.fmt >= 2); if (s.alpha) writeFileSync(join(a, `${n}a.png`), png(draw(s, true), s.w, s.h, 3, 1)); });
  log(`sheets drawn, ${sec()} s`);
  const r = spawnSync(tool, ['-i', a, '-o', b, '-n', 'realesr-animevideov3', '-s', String(S), '-f', 'png', '-m', join(dirname(tool), 'models')], { encoding: 'utf8', maxBuffer: 1 << 28 }), made = readdirSync(b).length, want = readdirSync(a).length;
  if (made < want) throw new Error(`the enlarger made ${made} of ${want} sheets (exit ${r.status}): ${(r.error ?? r.stderr ?? '').toString().replace(/[\d.]+%\s*/g, '').slice(-600)}`);
  log(`enlarged, ${sec()} s`); rmSync(a, { recursive: true, force: true });
  let next = 0, n = 0; await Promise.all(Array.from({ length: Math.max(1, Math.min(ss.length, availableParallelism() >> 1, 6)) }, () => new Promise((ok, no) => {
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: { hdpack: 1 } }), go = () => { if (next >= ss.length) { w.terminate(); ok(); return; } const k = next++, m = String(k).padStart(4, '0'), s = ss[k]; w.postMessage({ s: { items: s.items }, files: [join(b, `${m}c.png`), s.alpha ? join(b, `${m}a.png`) : null], out }); };
    w.on('message', (c) => { n += c; go(); }); w.on('error', no); go();
  })));
  rmSync(tmp, { recursive: true, force: true }); writeFileSync(mark, `${version} ${id} ${n + old} pictures\n`); log(`${n} HD textures in ${sec()} s`); return n;
}
if (isMainThread && import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2), k = args.indexOf('--limit'), limit = k >= 0 ? +args.splice(k, 2)[1] : Infinity, m = args.indexOf('--seen'), seenFile = m >= 0 ? args.splice(m, 2)[1] : null;
  if (args.length < 3) { console.error('usage: node tools/hd-pack.mjs <disc> <out dir> <realesrgan-ncnn-vulkan> [--limit N] [--seen FILE]'); process.exit(2); }
  await build(args[0], args[1], args[2], { limit, seenFile });
}
