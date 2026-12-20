// Builds a fake GameCube disc around a test DOL and runs the same path the PWA worker uses.
import { Asm } from './asm.js';
import { extractDol } from '../src/disc.js';
import { Runtime } from '../src/runtime.js';

const A = new Asm(0x80003100);
A.label('main').li(3, 10).mflr(0).stw(0, 4, 1).stwu(1, -16, 1).bl('fact').addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr();
A.label('fact').mflr(0).stw(0, 4, 1).stwu(1, -16, 1).stw(31, 12, 1).mr(31, 3)
  .cmpwi(0, 3, 1).ble(0, 'f1').addi(3, 3, -1).bl('fact').mullw(3, 3, 31).b('fout')
  .label('f1').li(3, 1).label('fout').lwz(31, 12, 1).addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr();
const code = A.words();

// DOL: one text section at file offset 0x100
const dol = new Uint8Array(0x100 + code.length * 4), dv = new DataView(dol.buffer);
dv.setUint32(0x00, 0x100); dv.setUint32(0x48, A.base); dv.setUint32(0x90, code.length * 4); dv.setUint32(0xe0, A.addr('main'));
code.forEach((w, k) => dv.setUint32(0x100 + 4 * k, w));

// Disc: header with magic, id, name, DOL at 0x20000
const disc = new Uint8Array(0x20000 + dol.length), ddv = new DataView(disc.buffer);
disc.set(new TextEncoder().encode('GTST01'), 0); disc.set(new TextEncoder().encode('Recomp Test Disc'), 0x20);
ddv.setUint32(0x1c, 0xc2339f3d); ddv.setUint32(0x420, 0x20000); disc.set(dol, 0x20000);

import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./fixture.iso', import.meta.url), disc);
const got = await extractDol(async (a, b) => disc.slice(a, b), disc.length);
const rt = new Runtime();
const info = rt.loadDolBytes(got.dol);
const s = rt.compileAll([0x80009000]); // also an entry with no code: must stub, not break the module
rt.reg(1, 0x80400000);
rt.call(info.entry);
const ok = s.emptyEntries?.length === 1 && got.id === 'GTST01' && got.name === 'Recomp Test Disc' && rt.reg(3) === 3628800;
console.log(`disc ${got.id} "${got.name}", ${s.functions} functions, main() -> ${rt.reg(3)} ${ok ? 'OK' : 'WRONG'}`);
process.exit(ok ? 0 : 1);
