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
if (!ok) process.exit(1);

// --- container formats ---
{
  const bs = 0x8000, nblk = Math.ceil(disc.length / bs), head = new Uint8Array(0x8000), blocks = [];
  head.set(new TextEncoder().encode('CISO')); new DataView(head.buffer).setUint32(4, bs, true);
  for (let k = 0; k < nblk; k++) {
    const blk = disc.slice(k * bs, (k + 1) * bs);
    if (blk.some((x) => x)) { head[8 + k] = 1; const full = new Uint8Array(bs); full.set(blk); blocks.push(full); }
  }
  const ciso = new Uint8Array(0x8000 + blocks.length * bs); ciso.set(head); blocks.forEach((b, k) => ciso.set(b, 0x8000 + k * bs));
  const c = await extractDol(async (a, b) => ciso.slice(a, b), ciso.length);
  const same = c.dol.length === got.dol.length && c.dol.every((x, k) => x === got.dol[k]);
  console.log(`ciso: ${c.format} ${c.id} dol ${same ? 'matches' : 'DIFFERS'}`);
  const rvz = new Uint8Array(0x9000); rvz.set(new TextEncoder().encode('RVZ\x01'));
  const junk = new Uint8Array(0x9000).fill(1);
  const msgs = [];
  for (const f of [rvz, junk]) try { await extractDol(async (a, b) => f.slice(a, b), f.length); msgs.push('no error'); } catch (e) { msgs.push(e.message.slice(0, 40)); }
  console.log('errors:', msgs.join(' | '));
  if (!same || c.format !== 'CISO' || msgs.includes('no error')) process.exit(1);
}

// --- boot probe: low memory + a game that polls the VI line register forever ---
{
  const { setupLowMemory, runProbe } = await import('../src/boot.js');
  const B = new Asm(0x80003100);
  B.label('main').li32(9, 0xcc00202c).label('spin').lwz(4, 0, 9).lwz(5, 0x28, 0).cmpwi(0, 3, 0).beq(0, 'spin').blr();
  const code2 = B.words(), dol2 = new Uint8Array(0x100 + code2.length * 4), d2 = new DataView(dol2.buffer);
  d2.setUint32(0, 0x100); d2.setUint32(0x48, B.base); d2.setUint32(0x90, code2.length * 4); d2.setUint32(0xe0, B.addr('main'));
  code2.forEach((w, k) => d2.setUint32(0x100 + 4 * k, w));
  const rt2 = new Runtime(); const info2 = rt2.loadDolBytes(dol2); rt2.compileAll();
  await setupLowMemory(rt2, { read: async (a, b) => disc.slice(a, b) }, disc.subarray(0, 0x440));
  rt2.reg(3, 0);
  const rep = runProbe(rt2, info2.entry, { seconds: 0.5, tickEvery: 1000 });
  const ok2 = rep.reason === 'time limit' && rep.hot[0][0] === (B.addr('spin') >>> 0).toString(16) && rt2.reg(5) === 0x01800000 && rep.hwTop[0][1] === 'VI (video)';
  console.log(`probe: ${rep.reason}, hot loop ${rep.hot[0][0]}, mem size ${rt2.reg(5).toString(16)}, top reg ${rep.hwTop[0].join(' ')} ${ok2 ? 'OK' : 'WRONG'}`);
  if (!ok2) process.exit(1);
}

// --- interrupts: OS-style vector at 0x80000500 (copied into RAM), rfi-as-jump into the handler, rfi back ---
{
  const { runProbe } = await import('../src/boot.js');
  const V = new Asm(0x80000500); // vector stub: save SRR0, jump to real handler with rfi
  V.X(339, 22, 26, 0).li32(20, 0x80003400).X(467, 20, 26, 0).XL(50, 0, 0, 0);
  const M = new Asm(0x80003100);
  M.label('main').li32(9, 0xcc003004).li(3, 0x100).stw(3, 0, 9)          // PI mask: VI
    .li32(9, 0xcc002030).lis(3, 0x1000).stw(3, 0, 9)                        // VI DI0 enabled
    .X(83, 3, 0, 0).D(24, 3, 3, 0x8000).X(146, 3, 0, 0)                     // MSR |= EE
    .mflr(30).w(() => (15 << 26) | (5 << 21) | ((M.addr('wait') >>> 16) & 0xffff)).w(() => (24 << 26) | (5 << 21) | (5 << 16) | (M.addr('wait') & 0xffff)).mtlr(5) // LR == loop address (as in the OS idle loop)
    .li32(8, 0x80001000).label('wait').lwz(4, 0, 8).cmpwi(0, 4, 3).blt(0, 'wait').mtlr(30).blr();
  const H = new Asm(0x80003400); // real handler: count, ack VI, restore SRR0, rfi
  H.li32(20, 0x80001000).lwz(21, 0, 20).addi(21, 21, 1).stw(21, 0, 20).li32(20, 0xcc002030).lis(21, 0x1000).stw(21, 0, 20)
    .X(467, 22, 26, 0).bl('load').li32(20, 0x80001010).li(21, 0xbad).stw(21, 0, 20).blr()   // rfi happens in a callee; code after must not run
    .label('load').XL(50, 0, 0, 0);
  const mw = M.words(), hw = H.words(), size = 0x400 + hw.length * 4;
  const dol3 = new Uint8Array(0x100 + size), d3 = new DataView(dol3.buffer);
  d3.setUint32(0, 0x100); d3.setUint32(0x48, M.base); d3.setUint32(0x90, size); d3.setUint32(0xe0, M.addr('main'));
  mw.forEach((w, k) => d3.setUint32(0x100 + 4 * k, w)); hw.forEach((w, k) => d3.setUint32(0x100 + 0x300 + 4 * k, w));
  const rt3 = new Runtime(); const info3 = rt3.loadDolBytes(dol3); rt3.compileAll([0x80003400]);
  V.words().forEach((w, k) => rt3.dv.setUint32(rt3.physOf(0x80000500 + 4 * k), w)); // "OS copies its vector"
  rt3.spr('MSR', 0x2032);
  const rep = runProbe(rt3, info3.entry, { seconds: 2, tickEvery: 500 });
  const count = rt3.dv.getUint32(rt3.physOf(0x80001000));
  const poison = rt3.dv.getUint32(rt3.physOf(0x80001010));
  const ok3 = rep.reason === 'entry function returned' && count === 3 && rep.rfiJumps === 3 && rep.lossySwitches === 0 && poison === 0;
  console.log(`interrupts: ${rep.reason}, handler ran ${count}x, poison ${poison}, rfi jumps ${rep.rfiJumps}, ${rep.ms} ms ${ok3 ? 'OK' : 'WRONG ' + JSON.stringify(rep.exceptions)}`);
  if (!ok3) process.exit(1);
}

// --- OS "real mode" call: rfi to a physical address with MMU off, callee returns with rfi to LR ---
{
  const { runProbe } = await import('../src/boot.js');
  const M = new Asm(0x80003100);
  M.label('main').mflr(0).stw(0, 4, 1).stwu(1, -16, 1)
    .w(() => (15 << 26) | (3 << 21) | ((M.addr('cfg') >>> 16) & 0xffff)).w(() => (24 << 26) | (3 << 21) | (3 << 16) | (M.addr('cfg') & 0xffff))
    .bl('real').li32(8, 0x80001000).lwz(4, 0, 8).addi(4, 4, 1).stw(4, 0, 8).li(5, 7)
    .addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr();
  M.label('real').rlwinm(3, 3, 0, 2, 31).X(467, 3, 26, 0).X(83, 4, 0, 0).rlwinm(4, 4, 0, 28, 25).X(467, 4, 27, 0).XL(50, 0, 0, 0);
  M.label('cfg').li(6, 9).mflr(3).X(467, 3, 26, 0).X(83, 4, 0, 0).D(24, 4, 4, 0x30).X(467, 4, 27, 0).XL(50, 0, 0, 0);
  const w = M.words(), dol4 = new Uint8Array(0x100 + w.length * 4), d4 = new DataView(dol4.buffer);
  d4.setUint32(0, 0x100); d4.setUint32(0x48, M.base); d4.setUint32(0x90, w.length * 4); d4.setUint32(0xe0, M.addr('main'));
  w.forEach((x, k) => d4.setUint32(0x100 + 4 * k, x));
  const rt4 = new Runtime(); const info4 = rt4.loadDolBytes(dol4); rt4.compileAll(); rt4.spr('MSR', 0x2032); rt4.reg(1, 0x80400000);
  const rep = runProbe(rt4, info4.entry, { seconds: 1 });
  const cnt = rt4.dv.getUint32(rt4.physOf(0x80001000));
  const ok4 = rep.reason === 'entry function returned' && cnt === 1 && rt4.reg(5) === 7 && rt4.reg(6) === 9 && (rt4.spr('MSR') & 0x30) === 0x30;
  console.log(`real-mode call: ${rep.reason}, continuation ran ${cnt}x, r5=${rt4.reg(5)} r6=${rt4.reg(6)} ${ok4 ? 'OK' : 'WRONG'}`);
  if (!ok4) process.exit(1);
}
