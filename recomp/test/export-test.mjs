// Builds a tiny GameCube disc with a file table (main.dol, RELS.arc, rels/x.rel, other files) and checks
// that exportCode sends exactly the code files, reassembling to identical bytes.
import { exportCode, listFst } from '../src/export.js';
import { createHash } from 'node:crypto';
const disc = new Uint8Array(0x60000), dv = new DataView(disc.buffer);
disc.set(new TextEncoder().encode('GZLE01'), 0); dv.setUint32(0x1c, 0xc2339f3d);
// DOL at 0x10000: one text section of 0x3000 bytes at 0x80003100, entry inside it
const dol = 0x10000; dv.setUint32(dol + 0, 0x100); dv.setUint32(dol + 0x48, 0x80003100); dv.setUint32(dol + 0x90, 0x3000); dv.setUint32(dol + 0xe0, 0x80003140);
for (let i = 0; i < 0x3000; i++) disc[dol + 0x100 + i] = (i * 7) & 0xff;
dv.setUint32(0x420, dol);
const files = [['RELS.arc', 0x20000, 900000 > 0 ? 0x9000 : 0], ['opening.bnr', 0x30000, 0x100], ['rels/', 0, 0], ['rels/d_a_x.rel', 0x32000, 0x1234], ['rels/note.txt', 0x34000, 0x10]];
// entries: 0 root, 1 RELS.arc, 2 opening.bnr, 3 dir rels (next 6), 4 d_a_x.rel, 5 note.txt
const names = ['RELS.arc', 'opening.bnr', 'rels', 'd_a_x.rel', 'note.txt'];
const ent = [[1, 0, 0, 6]], strs = []; let so = 0; const off = names.map((n) => { const o = so; so += n.length + 1; strs.push(n); return o; });
ent.push([0, off[0], 0x20000, 0x9000], [0, off[1], 0x30000, 0x100], [1, off[2], 0, 6], [0, off[3], 0x32000, 0x1234], [0, off[4], 0x34000, 0x10]);
const fstOff = 0x50000; ent.forEach(([d, no, a, b], i) => { dv.setUint32(fstOff + i * 12, (d << 24) | no); dv.setUint32(fstOff + i * 12 + 4, a); dv.setUint32(fstOff + i * 12 + 8, b); });
let p = fstOff + ent.length * 12; for (const n of strs) { disc.set(new TextEncoder().encode(n), p); p += n.length + 1; }
dv.setUint32(0x424, fstOff); dv.setUint32(0x428, p - fstOff);
for (const [a, n] of [[0x20000, 0x9000], [0x32000, 0x1234]]) for (let i = 0; i < n; i++) disc[a + i] = (i * 13 + a) & 0xff;
const listed = listFst(disc.subarray(fstOff, p)).map((f) => f.path).join(',');
if (listed !== 'RELS.arc,opening.bnr,rels/d_a_x.rel,rels/note.txt') throw new Error('fst ' + listed);
const got = new Map();
const fetchFn = async (url, { body }) => { const j = JSON.parse(body); (got.get(j.name) ?? got.set(j.name, []).get(j.name))[j.part] = Buffer.from(j.data, 'base64'); got.get(j.name).meta = j; return { ok: true, text: async () => '' }; };
const blob = new Blob([disc]);
const r = await exportCode(blob, { fetchFn });
const names2 = [...got.keys()].join(',');
if (names2 !== 'sys/main.dol,files/RELS.arc,files/rels/d_a_x.rel') throw new Error('sent ' + names2);
for (const [n, parts] of got) {
  const b = Buffer.concat(parts);
  if (b.length !== parts.meta.size || createHash('sha1').update(b).digest('hex') !== parts.meta.sha1) throw new Error('mismatch ' + n);
}
console.log(`export test OK (${r.files} files, ${r.bytes} bytes)`);
