// Disc access for the build tools (Node): .iso/.gcm/.ciso/.rvz as one flat disc, its files, Yaz0 and RARC archives.
import { openSync, readSync, statSync } from 'node:fs';
import zlib from 'node:zlib';
import { openDisc } from '../src/disc.js';
import { listFst } from '../src/export.js';

const SECTOR = 0x8000;
export function lfg(seed, skip, n) {                 // disc padding generator (see native/rvz.c)
  const b = new Uint32Array(521), out = new Uint8Array(n), dv = new DataView(seed.buffer, seed.byteOffset), sh = [24, 18, 8, 0];
  const next = () => { for (let i = 0; i < 32; i++) b[i] ^= b[i + 489]; for (let i = 32; i < 521; i++) b[i] ^= b[i - 32]; };
  for (let i = 0; i < 17; i++) b[i] = dv.getUint32(4 * i);
  for (let i = 17; i < 521; i++) b[i] = (b[i - 17] << 23) ^ (b[i - 16] >>> 9) ^ b[i - 1];
  for (let i = 0; i < 4; i++) next();
  for (; skip >= 2084; skip -= 2084) next();
  for (let k = 0; k < n; k++, skip++) { if (skip === 2084) { next(); skip = 0; } out[k] = b[skip >> 2] >>> sh[skip & 3]; }
  return out;
}
// raw(a, b) -> bytes of the file. Returns { size, read(a, b) } over the disc.
export function openRvz(raw) {
  const u32 = (b, o) => b.readUInt32BE(o), u64 = (b, o) => Number(b.readBigUInt64BE(o));
  const h = Buffer.from(raw(0, 0x48 + 0xdc)), d = h.subarray(0x48), comp = u32(d, 4), chunk = u32(d, 0xc), size = u64(h, 0x24);
  if (u32(d, 0) === 2) throw new Error('This is a Wii disc. Only GameCube discs are supported.');
  if (comp !== 0 && comp !== 5) throw new Error('This .rvz uses an old compression method. In Dolphin, convert it to RVZ with Zstandard.');
  if (comp === 5 && !zlib.zstdDecompressSync) throw new Error(`Reading .rvz needs Node 22.15 or newer (this is ${process.version}).`);
  const expand = (off, n, c) => { const b = Buffer.from(raw(off, off + n)); return c && comp === 5 ? zlib.zstdDecompressSync(b) : b; };
  const rt = expand(u64(d, 0xb8), u32(d, 0xc0), true), gt = expand(u64(d, 0xc8), u32(d, 0xd0), true), raws = [];
  for (let k = 0; k < u32(d, 0xb4); k++) { const o = 0x18 * k, off = u64(rt, o), cut = off % SECTOR; raws.push({ off: off - cut, size: u64(rt, o + 8) + cut, group: u32(rt, o + 16) }); }
  const cache = new Map();
  const get = (w, i) => {
    const g = w.group + i; if (cache.has(g)) return cache.get(g);
    const o = 0xc * g, s = u32(gt, o + 4), n = s & 0x7fffffff, packed = u32(gt, o + 8), at = i * chunk, len = Math.min(chunk, w.size - at);
    let out = Buffer.alloc(len);
    if (n) {
      const b = expand(u32(gt, o) * 4, n, s >>> 31);
      if (!packed) b.copy(out, 0, 0, len);
      else for (let p = 0, q = 0; p + 4 <= packed;) {
        const x = u32(b, p), l = x & 0x7fffffff; p += 4;
        if (x >>> 31) { out.set(lfg(b.subarray(p, p + 68), (w.off + at + q) % SECTOR, l), q); p += 68; } else { b.copy(out, q, p, p + l); p += l; }
        q += l;
      }
    }
    if (cache.size > 64) cache.delete(cache.keys().next().value);
    cache.set(g, out); return out;
  };
  const read = (a, b) => {
    const out = new Uint8Array(b - a);
    for (const w of raws) for (let pos = Math.max(a, w.off), end = Math.min(b, w.off + w.size); pos < end;) {
      const i = Math.floor((pos - w.off) / chunk), o = (pos - w.off) % chunk, c = get(w, i), n = Math.min(c.length - o, end - pos);
      out.set(c.subarray(o, o + n), pos - a); pos += n;
    }
    if (a < 0x80) out.set(d.subarray(0x10 + a, 0x10 + Math.min(b, 0x80)), 0);
    return out;
  };
  return { size, read };
}
// { size, slice(a, b) -> Promise<bytes> } for extractDol(), whatever the container
export function openImage(path) {
  const fd = openSync(path, 'r'), size = statSync(path).size;
  const raw = (a, b) => { const u = new Uint8Array(b - a); readSync(fd, u, 0, b - a, a); return u; };
  if (Buffer.from(raw(0, 4)).toString('latin1') !== 'RVZ\x01') return { size, slice: async (a, b) => raw(a, b) };
  const r = openRvz(raw); return { size: r.size, slice: async (a, b) => r.read(a, b) };
}
// Yaz0-compressed data -> plain (anything else is returned as is)
export function yaz0(src) {
  if (src[0] !== 0x59 || src[1] !== 0x61 || src[2] !== 0x7a || src[3] !== 0x30) return src;
  const n = (src[4] << 24 | src[5] << 16 | src[6] << 8 | src[7]) >>> 0, out = Buffer.alloc(n);
  let s = 16, d = 0;
  while (d < n) {
    const code = src[s++];
    for (let bit = 7; bit >= 0 && d < n; bit--) {
      if (code & (1 << bit)) out[d++] = src[s++];
      else {
        const b1 = src[s++], b2 = src[s++], dist = ((b1 & 15) << 8 | b2) + 1;
        let len = b1 >> 4; len = len ? len + 2 : src[s++] + 0x12;
        for (let k = 0; k < len; k++, d++) out[d] = out[d - dist];
      }
    }
  }
  return out;
}
// files of a RARC archive: [name, bytes]
export function rarc(bytes) {
  const b = Buffer.from(yaz0(bytes)); if (b.toString('latin1', 0, 4) !== 'RARC') throw new Error('not a RARC archive');
  const u = (o) => b.readUInt32BE(o), n = u(0x28), ents = 0x20 + u(0x2c), strs = 0x20 + u(0x34), data = 0x20 + u(0x0c), out = [];
  for (let k = 0; k < n; k++) {
    const e = ents + 0x14 * k, a = u(e + 4), s = strs + (a & 0xffffff); if (!((a >>> 24) & 1)) continue;   // directories
    out.push([b.toString('latin1', s, b.indexOf(0, s)), b.subarray(data + u(e + 8), data + u(e + 8) + u(e + 12))]);
  }
  return out;
}
// every file on the disc: { path, offset, size }
export async function discFiles(img) { const d = await openDisc(img.slice, img.size), h = Buffer.from(await d.read(0x424, 0x42c)), off = h.readUInt32BE(0); return h.readUInt32BE(4) < 12 ? [] : listFst(await d.read(off, off + h.readUInt32BE(4))); }
// one file's bytes, by the end of its path (any case), or null
export async function discFile(img, name) { const f = (await discFiles(img)).find((x) => x.path.toLowerCase().endsWith(name)); return f ? await (await openDisc(img.slice, img.size)).read(f.offset, f.offset + f.size) : null; }
// every REL on the disc (loose and in RELS.arc): Map name -> decompressed bytes
export async function discRels(img) {
  const d = await openDisc(img.slice, img.size), h = Buffer.from(await d.read(0x424, 0x42c)), off = h.readUInt32BE(0), out = new Map();
  const add = (p, b) => out.set(p.split('/').pop().replace(/\.rel$/i, ''), yaz0(b));
  for (const f of listFst(await d.read(off, off + h.readUInt32BE(4)))) {
    if (/\.rel$/i.test(f.path)) add(f.path, await d.read(f.offset, f.offset + f.size));
    else if (/(^|\/)rels\.arc$/i.test(f.path)) for (const [n, b] of rarc(await d.read(f.offset, f.offset + f.size))) if (/\.rel$/i.test(n)) add(n, b);
  }
  return out;
}
