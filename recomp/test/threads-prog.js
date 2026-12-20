// Mini OS for thread tests: threads A and B ping-pong five times through SDK-style
// OSSaveContext (r3=1 on resume, srr0=LR) and OSLoadContext (sets current context, rfi).
import { Asm } from './asm.js';
import { Runtime } from '../src/runtime.js';
import { runThreaded } from '../src/threads.js';
export const CA = 0x80100000, CB = 0x80100400, NA = 0x80001000, NB = 0x80001004, IRQ = 0x80001008, IDLE = 0x80100800;
export function buildPingPong(irq = false) {
  const A = new Asm(0x80003100);
  const la = (r, l) => A.w(() => (15 << 26) | (r << 21) | ((A.addr(l) >>> 16) & 0xffff)).w(() => (24 << 26) | (r << 21) | (r << 16) | (A.addr(l) & 0xffff));
  A.label('main');
  if (irq) A.li32(9, 0xcc003004).li(3, 0x100).stw(3, 0, 9).li32(9, 0xcc002030).lis(3, 0x1000).stw(3, 0, 9); // PI mask VI, VI DI0 on
  A.li(14, 5).li32(9, CB).li(10, 0).stw(10, 0x84, 9).li32(10, 0x1032).stw(10, 0x19c, 9).li32(10, 0x80300000).stw(10, 4, 9);
  la(10, 'threadB'); A.stw(10, 0x198, 9)
    .label('aloop').li32(8, NA).lwz(7, 0, 8).addi(7, 7, 1).stw(7, 0, 8);
  if (irq) A.lis(4, 0x8000).li32(3, IDLE).stw(3, 0xd4, 4)          // like SelectThread: current context = idle context
    .mflr(30).w(() => (15 << 26) | (6 << 21) | ((A.addr('wait') >>> 16) & 0xffff)).w(() => (24 << 26) | (6 << 21) | (6 << 16) | (A.addr('wait') & 0xffff)).mtlr(6)
    .li32(8, IRQ).lwz(5, 0, 8).label('wait').lwz(6, 0, 8).cmpw(0, 6, 5).beq(0, 'wait')  // wait for an interrupt
    .li32(3, CA).stw(3, 0xd4, 4);
  A
    .li32(3, CA).li32(4, CB).bl('yield').addi(14, 14, -1).cmpwi(0, 14, 0).bne(0, 'aloop')
    .w(0x44000002).blr();
  A.label('threadB').li32(8, NB).lwz(7, 0, 8).addi(7, 7, 1).stw(7, 0, 8).li32(3, CB).li32(4, CA).bl('yield').b('threadB');
  A.label('yield').mflr(0).stw(0, 4, 1).stwu(1, -16, 1).stw(4, 8, 1).bl('save').cmpwi(0, 3, 0).bne(0, 'resumed')
    .lwz(3, 8, 1).bl('load').label('resumed').addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr();
  A.label('save').D(47, 0, 3, 0).li(4, 1).stw(4, 12, 3).mflr(0).stw(0, 0x198, 3).stw(0, 0x84, 3).X(83, 4, 0, 0).stw(4, 0x19c, 3).li(3, 0).blr();
  A.label('load').lis(4, 0x8000).stw(3, 0xd4, 4).lwz(4, 0x198, 3).X(467, 4, 26, 0).lwz(4, 0x19c, 3).X(467, 4, 27, 0)
    .lwz(4, 0x84, 3).mtlr(4).D(46, 0, 3, 0).XL(50, 0, 0, 0);
  // vector at 0x80000500 (copied by the test like the OS does): save SRR0, rfi-jump to handler; handler counts, acks VI, rfi back
  const V = new Asm(0x80000500); V.X(339, 22, 26, 0); V.w(() => (15 << 26) | (20 << 21) | ((A.addr('handler') >>> 16) & 0xffff)).w(() => (24 << 26) | (20 << 21) | (20 << 16) | (A.addr('handler') & 0xffff));
  V.X(467, 20, 26, 0).XL(50, 0, 0, 0);
  A.label('handler').li32(20, IRQ).lwz(21, 0, 20).addi(21, 21, 1).stw(21, 0, 20).li32(20, 0xcc002030).lis(21, 0x1000).stw(21, 0, 20)
    .X(467, 22, 26, 0).bl('hload').li32(20, IRQ + 8).li(21, 0xbad).stw(21, 0, 20).blr()
    .label('hload').XL(50, 0, 0, 0);
  const w = A.words(), dol = new Uint8Array(0x100 + w.length * 4), d = new DataView(dol.buffer);
  d.setUint32(0, 0x100); d.setUint32(0x48, A.base); d.setUint32(0x90, w.length * 4); d.setUint32(0xe0, A.addr('main'));
  w.forEach((x, k) => d.setUint32(0x100 + 4 * k, x));
  return { dol, threadB: A.addr('threadB'), handler: A.addr('handler'), vector: V.words() };
}
// Runs the ping-pong; spawn() makes a thread worker. Resolves { ok, line }.
export async function pingPong(spawn, irq = false) {
  const { dol, threadB, handler, vector } = buildPingPong(irq);
  const rt = new Runtime({ shared: true });
  const info = rt.loadDolBytes(dol);
  rt.compileAll([threadB, handler]);
  rt.reg(1, 0x80400000); rt.spr('MSR', irq ? 0x9032 : 0x1032);
  if (irq) { vector.forEach((x, k) => rt.dv.setUint32(rt.physOf(0x80000500 + 4 * k), x)); rt.dv.setUint32(rt.physOf(CB + 0x19c), 0x9032); }
  rt.dv.setUint32(rt.physOf(0x800000d4), CA);
  const rep = await runThreaded(rt, info.entry, { seconds: 3, spawn, hostSc: true, tickEvery: 5000 });
  const budget = rt.dv.getInt32(0x1800, true);
  const na = rt.dv.getUint32(rt.physOf(NA)), nb = rt.dv.getUint32(rt.physOf(NB)), ni = rt.dv.getUint32(rt.physOf(IRQ)), poison = rt.dv.getUint32(rt.physOf(IRQ + 8));
  const ok = rep.reason === 'guest sc (test done)' && na === 5 && nb === 5 && rep.threads === 2 && rep.switches === 10 && rep.lossySwitches === 0 && budget <= 5000 && (!irq || ni >= 5) && poison === 0;
  return { ok, line: `threads${irq ? ' + interrupts' : ''}: ${rep.reason}, ${irq ? ni + ' interrupts, ' : ''} A ran ${na}x, B ran ${nb}x, ${rep.threads} workers, ${rep.switches} switches, lossy ${rep.lossySwitches}, budget ${budget} ${ok ? 'OK' : 'WRONG'}` };
}
