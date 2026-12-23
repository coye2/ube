// Volcano Island's .ttl texture files: which kinds of entries there are, and which GameCube format each one is, going by textures the game has shown.
// usage: node tools/ttl-list.mjs <disc> [seen file]
import { existsSync } from 'node:fs'; import { openImage, discFiles } from './gcdisc.mjs'; import { openDisc } from '../src/disc.js'; import { seenIn } from './hd-pack.mjs';
const [disc, seen] = process.argv.slice(2), img = openImage(disc), d = await openDisc(img.slice, img.size), known = new Map(), kinds = new Map(); let total = 0, bad = 0;
if (seen && existsSync(seen)) for (const { b } of seenIn(seen)) { const at = b.readUInt32BE(0x1c); known.set(b.toString('latin1', at + ((b.length - at) >> 1 & ~31), at + ((b.length - at) >> 1 & ~31) + 32), b); }
for (const f of await discFiles(img)) {
  if (!/\.(ttl|trb)$/i.test(f.path)) continue; const x = Buffer.from(await d.read(f.offset, f.offset + f.size)); let s = null;
  for (let p = 12; p + 8 <= x.length;) { const t = x.toString('latin1', p, p + 4), n = x.readUInt32BE(p + 4); if (t === 'TCES') { s = x.subarray(p + 8, p + 8 + n); break; } p += 8 + n; }
  if (!s || !x.includes('TTL\0', Math.max(0, x.length - 4096), 'latin1')) continue; const n = s.readUInt32BE(0), at = s.readUInt32BE(4); if (n > 2000 || at + n * 0x34 > s.length) { bad++; continue; }
  for (let k = 0; k < n; k++) { const e = Array.from({ length: 13 }, (_, i) => s.readUInt32BE(at + 0x34 * k + 4 * i)), key = e[0].toString(16) + ' ' + [4, 9, 10, 11].map((i) => (e[i] > 16 ? '+' : e[i])).join(); total++;
    const q = kinds.get(key) ?? { n: 0, ex: [], fmt: new Map(), dims: new Set() }; kinds.set(key, q); q.n++; if (q.dims.size < 8) q.dims.add(`${e[2]}x${e[3]}:${e[6].toString(16)}`); if (q.ex.length < 3) q.ex.push(e.map((v) => v.toString(16)).join(' '));
    const o = e[5] + (e[6] >> 1 & ~31), b = known.get(s.toString('latin1', o, o + 32)); if (b) { const np = b.readUInt16BE(0xa), po = np ? s.indexOf(b.subarray(0x20, 0x20 + Math.min(np, 16) * 2)) : 0, m = `gx ${b[0]}/${b[9]} ${b.readUInt16BE(2)}x${b.readUInt16BE(4)} mips ${b[0x18]} wrap ${b[6]}${b[7]} pal ${np} at ${po.toString(16)} | ${e.map((v) => v.toString(16)).join(' ')}`; if (q.fmt.size < 5) q.fmt.set(m, 1); } }
}
console.log(`${total} textures, ${bad} files not understood`); for (const [k, q] of [...kinds].sort((a, b) => b[1].n - a[1].n)) { console.log(`${k}: ${q.n}; ${[...q.dims].join(' ')}`); for (const e of q.ex) console.log('   ' + e); for (const m of q.fmt.keys()) console.log('   = ' + m); }
