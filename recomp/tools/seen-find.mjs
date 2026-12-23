// Where on the disc are the textures the game has shown? For working out a game's own file format: looks for each texture's data in every file.
// usage: node tools/seen-find.mjs <disc> <seen file>
import { openImage, discFiles } from './gcdisc.mjs'; import { openDisc } from '../src/disc.js'; import { seenIn } from './hd-pack.mjs';
const [disc, seen] = process.argv.slice(2), img = openImage(disc), d = await openDisc(img.slice, img.size), files = await discFiles(img), t0 = Date.now(), hex = (b) => Buffer.from(b).toString('hex').replace(/(.{8})/g, '$1 ');
const kinds = new Map(); for (const f of files) { const e = f.path.match(/\.[^./]*$/)?.[0].toLowerCase() ?? '-', k = kinds.get(e) ?? { n: 0, size: 0, first: f }; k.n++; k.size += f.size; kinds.set(e, k); }
for (const [e, k] of [...kinds].sort((a, b) => b[1].size - a[1].size)) console.log(`${e}: ${k.n} files, ${(k.size / 1e6).toFixed(1)} MB, e.g. ${k.first.path} ${hex(await d.read(k.first.offset, k.first.offset + Math.min(48, k.first.size)))}`);
const need = new Map(), bits = new Uint8Array(1 << 21); let count = 0;                         // key: 8 bytes from the middle of the picture
for (const { b } of seenIn(seen)) { const at = b.readUInt32BE(0x1c), o = at + ((b.length - at) >> 1 & ~31), k = b.readUInt32BE(o), k2 = b.readUInt32BE(o + 4); if (k === k2 || !k) continue; count++; const h = (Math.imul(k, 2654435761) >>> 8); bits[h >> 3] |= 1 << (h & 7); if (!need.has(k)) need.set(k, []); need.get(k).push({ b, at, o }); }
let found = 0; const per = new Map(), shown = new Map();
for (const f of files) {
  if (f.size < 64 || /\.(bik|fsb|thp|dsp|adp|dol|wav)$/i.test(f.path)) continue; const x = Buffer.from(await d.read(f.offset, f.offset + f.size)), n = x.length & ~3; let hits = 0;
  for (let p = 0; p + 8 <= n; p += 4) { const k = (x[p] << 24 | x[p + 1] << 16 | x[p + 2] << 8 | x[p + 3]) >>> 0, h = Math.imul(k, 2654435761) >>> 8; if (!(bits[h >> 3] & 1 << (h & 7))) continue; const l = need.get(k); if (!l) continue;
    for (const t of l) { const s = p - (t.o - t.at), m = t.b.length - t.at; if (s < 0 || s + m > x.length || x.compare(t.b, t.at, t.b.length, s, s + m)) continue; if (!t.hit) { t.hit = 1; found++; } hits++;
      const e = f.path.match(/\.[^./]*$/)?.[0].toLowerCase() ?? '-', c = shown.get(e) ?? 0; if (c < 8) { shown.set(e, c + 1); const same = f.path + ' ' + f.size; console.log(`${same}: fmt ${t.b[0]} ${t.b.readUInt16BE(2)}x${t.b.readUInt16BE(4)} mips ${t.b[0x18]} pal ${t.b.readUInt16BE(0xa)}/${t.b[9]} at ${s.toString(16)}, before: ${hex(x.subarray(Math.max(0, s - 64), s))}`); if (!c) { console.log('  head ' + hex(x.subarray(0, 320))); console.log('  tail ' + hex(x.subarray(-512))); } } } }
  if (hits) per.set(f.path, hits);
}
console.log(`${found} of ${count} seen textures are in the files as they are, in ${per.size} files, ${((Date.now() - t0) / 1000).toFixed(0)} s`); for (const [p, n] of [...per].slice(0, 30)) console.log(`  ${n} ${p}`);
