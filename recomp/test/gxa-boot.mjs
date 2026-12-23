// A guest program on a disc that streams the test scene (gxa-scene.mjs) through the graphics FIFO, for checking the whole game program
// with a picture: node test/gxa-boot.mjs <scene dir> <out dir>  -> <out>/gen (C sources) and <out>/disc.iso
import { readFileSync, writeFileSync } from 'node:fs';
import { Asm } from './asm.js';
import { generate } from '../tools/native-gen.mjs';
const [scene, out] = process.argv.slice(2), ram = readFileSync(scene + '/ram.bin'), fifo = readFileSync(scene + '/fifo.bin');
const A = new Asm(0x80003100), F = 0x80200000, data = [[0x80100000, ram.subarray(0x100000, 0x130000)], [F, fifo]];
A.label('main').li32(9, 0xcc002030).lis(3, 0x1000).stw(3, 0, 9).label('frame').li32(8, F - 1).li32(5, fifo.length).mtctr(5).li32(9, 0xcc008000)
  .label('b').D(35, 6, 8, 1).stb(6, 0, 9).bdnz('b').li32(5, 0x40000).mtctr(5).label('w').bdnz('w').b('frame');
const code = Buffer.alloc(A.words().length * 4); A.words().forEach((w, k) => code.writeUInt32BE(w, 4 * k));
const secs = [[A.base, code, 0], ...data.map(([a, b], k) => [a, b, 7 + k])], dol = Buffer.alloc(0x100 + secs.reduce((n, [, b]) => n + ((b.length + 3) & ~3), 0)); let off = 0x100;
for (const [a, b, k] of secs) { const n = (b.length + 3) & ~3; dol.writeUInt32BE(off, 4 * k); dol.writeUInt32BE(a >>> 0, 0x48 + 4 * k); dol.writeUInt32BE(n, 0x90 + 4 * k); b.copy(dol, off); off += n; } dol.writeUInt32BE(A.base >>> 0, 0xe0);
generate({ dol: new Uint8Array(dol), out: out + '/gen' });
const disc = Buffer.alloc(0x20000 + dol.length); disc.write('GTST01'); disc.writeUInt32BE(0xc2339f3d, 0x1c); disc.writeUInt32BE(0x20000, 0x420); dol.copy(disc, 0x20000); writeFileSync(out + '/disc.iso', disc);
