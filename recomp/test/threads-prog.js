// Mini OS for thread tests: threads A and B ping-pong five times through SDK-style
// OSSaveContext (r3=1 on resume, srr0=LR) and OSLoadContext (sets current context, rfi).
import { Asm } from './asm.js';
import { Runtime } from '../src/runtime.js';
import { runThreaded } from '../src/threads.js';
export const CA = 0x80100000, CB = 0x80100400, NA = 0x80001000, NB = 0x80001004;
export function buildPingPong() {
  const A = new Asm(0x80003100);
  const la = (r, l) => A.w(() => (15 << 26) | (r << 21) | ((A.addr(l) >>> 16) & 0xffff)).w(() => (24 << 26) | (r << 21) | (r << 16) | (A.addr(l) & 0xffff));
  A.label('main').li(14, 5).li32(9, CB).li(10, 0).stw(10, 0x84, 9).li32(10, 0x1032).stw(10, 0x19c, 9).li32(10, 0x80300000).stw(10, 4, 9);
  la(10, 'threadB'); A.stw(10, 0x198, 9)
    .label('aloop').li32(8, NA).lwz(7, 0, 8).addi(7, 7, 1).stw(7, 0, 8)
    .li32(3, CA).li32(4, CB).bl('yield').addi(14, 14, -1).cmpwi(0, 14, 0).bne(0, 'aloop')
    .w(0x44000002).blr();
  A.label('threadB').li32(8, NB).lwz(7, 0, 8).addi(7, 7, 1).stw(7, 0, 8).li32(3, CB).li32(4, CA).bl('yield').b('threadB');
  A.label('yield').mflr(0).stw(0, 4, 1).stwu(1, -16, 1).stw(4, 8, 1).bl('save').cmpwi(0, 3, 0).bne(0, 'resumed')
    .lwz(3, 8, 1).bl('load').label('resumed').addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr();
  A.label('save').D(47, 0, 3, 0).li(4, 1).stw(4, 12, 3).mflr(0).stw(0, 0x198, 3).stw(0, 0x84, 3).X(83, 4, 0, 0).stw(4, 0x19c, 3).li(3, 0).blr();
  A.label('load').lis(4, 0x8000).stw(3, 0xd4, 4).lwz(4, 0x198, 3).X(467, 4, 26, 0).lwz(4, 0x19c, 3).X(467, 4, 27, 0)
    .lwz(4, 0x84, 3).mtlr(4).D(46, 0, 3, 0).XL(50, 0, 0, 0);
  const w = A.words(), dol = new Uint8Array(0x100 + w.length * 4), d = new DataView(dol.buffer);
  d.setUint32(0, 0x100); d.setUint32(0x48, A.base); d.setUint32(0x90, w.length * 4); d.setUint32(0xe0, A.addr('main'));
  w.forEach((x, k) => d.setUint32(0x100 + 4 * k, x));
  return { dol, threadB: A.addr('threadB') };
}
// Runs the ping-pong; spawn() makes a thread worker. Resolves { ok, line }.
export async function pingPong(spawn) {
  const { dol, threadB } = buildPingPong();
  const rt = new Runtime({ shared: true });
  const info = rt.loadDolBytes(dol);
  rt.compileAll([threadB]);
  rt.reg(1, 0x80400000); rt.spr('MSR', 0x1032);
  rt.dv.setUint32(rt.physOf(0x800000d4), CA);
  const rep = await runThreaded(rt, info.entry, { seconds: 3, spawn, hostSc: true, tickEvery: 5000 });
  const budget = rt.dv.getInt32(0x1800, true);
  const na = rt.dv.getUint32(rt.physOf(NA)), nb = rt.dv.getUint32(rt.physOf(NB));
  const ok = rep.reason === 'guest sc (test done)' && na === 5 && nb === 5 && rep.threads === 2 && rep.switches === 10 && rep.lossySwitches === 0 && budget <= 5000;
  return { ok, line: `threads: ${rep.reason}, A ran ${na}x, B ran ${nb}x, ${rep.threads} workers, ${rep.switches} switches, lossy ${rep.lossySwitches}, budget ${budget} ${ok ? 'OK' : 'WRONG'}` };
}
