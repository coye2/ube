// End-to-end tests of the native runtime (native/): small guest programs are recompiled to C, linked with the
// runtime by the system C compiler and booted from a disc image, in virtual time (deterministic).
// As Windows programs: CC="python3 -m ziglang cc -target x86_64-windows-gnu" RUN=wine node test/native-test.mjs
import { Asm } from './asm.js';
import { buildPingPong, CA, CB, NA, NB, IRQ } from './threads-prog.js';
import { generate } from '../tools/native-gen.mjs';
import { writeFileSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
const root = new URL('..', import.meta.url).pathname, work = root + '.cfuzz/native/', [CC, ...CCA] = (process.env.CC ?? 'gcc').split(' '), RUN = process.env.RUN ? [process.env.RUN] : [];
const RT = ['runtime.c', 'interp.c', 'fiber.c', 'hw.c', 'card.c', 'zelda_ucode.c', 'ax_ucode.c', 'gx.c', 'disc.c', 'heroes.c', 'rvz.c', 'third_party/zstddeclib.c'].map((f) => root + 'native/' + f);
const HARNESS = `#include "runtime.h"
#include <stdlib.h>
static void sc(CPU *c) { rt_stop("guest sc"); }
static void con(char ch) { putc(ch, stderr); }
/* args: disc, then w<addr>=<val> before the run, r<n>=<val>, m=<msr>, p<addr> prints a word after it */
int main(int argc, char **argv) {
  char err[200]; uint32_t entry; Disc *d = disc_open(argv[1], err, sizeof err); if (!d) { puts(err); return 1; }
  rt_init(); hw_init(d); hw.on_console = con; rt.on_sc = sc; rt.virtual_ms = 0.05; rt.limit_ms = 20000; rt.tick_every = 200;
  if (!rt_boot(d, &entry, err, sizeof err)) { puts(err); return 1; }
  cpu.r[1] = 0x80400000;
  for (int k = 2; k < argc; k++) { char *e = strchr(argv[k], '='); uint32_t v = e ? strtoul(e + 1, 0, 16) : 0, a = strtoul(argv[k] + 1, 0, 16);
    if (*argv[k] == 'w') ST32(a, v); else if (*argv[k] == 'r') cpu.r[a] = v; else if (*argv[k] == 'm') cpu.msr = v; }
  rt_run(entry); rt_report(stderr);
  printf("%s|%u|%u|%u|%u|%u|%llu|%x", rt.reason, rt.exceptions, rt.switches, rt.threads, rt.lossy, rt.rfi_jumps, (unsigned long long)rt.interp_calls, cpu.r[3]);
  for (int k = 2; k < argc; k++) if (*argv[k] == 'p') printf("|%x", LD32(strtoul(argv[k] + 1, 0, 16)));
  putchar(10); return 0;
}`;
const x = (v) => (v >>> 0).toString(16);
let fails = 0;
function makeDol(sections, entry) {        // sections: [addr, Uint8Array | words[], isText]
  const bytes = (b) => (b instanceof Uint8Array ? b : (() => { const u = new Uint8Array(b.length * 4), d = new DataView(u.buffer); b.forEach((w, k) => d.setUint32(4 * k, w >>> 0)); return u; })());
  const parts = sections.map(([a, b, t]) => [a, bytes(b), t]), dol = new Uint8Array(0x100 + parts.reduce((n, [, b]) => n + b.length, 0)), d = new DataView(dol.buffer);
  let off = 0x100, t = 0, n = 7;
  for (const [a, b, isText] of parts) { const k = isText ? t++ : n++; d.setUint32(4 * k, off); d.setUint32(0x48 + 4 * k, a); d.setUint32(0x90 + 4 * k, b.length); dol.set(b, off); off += b.length; }
  d.setUint32(0xe0, entry); return dol;
}
function run(name, { dol, vm = null, extra = [], args = [], ciso = false, prepare }, check) {
  const dir = work + name + '/'; rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  prepare?.(dir); generate({ dol, vm, out: dir, extra });
  const disc = new Uint8Array(0x20000 + dol.length), d = new DataView(disc.buffer);
  disc.set(new TextEncoder().encode('GTST01')); d.setUint32(0x1c, 0xc2339f3d); d.setUint32(0x420, 0x20000); disc.set(dol, 0x20000);
  let img = disc;
  if (ciso) { const bs = 0x8000, h = new Uint8Array(bs), bl = [h]; h.set(new TextEncoder().encode('CISO')); new DataView(h.buffer).setUint32(4, bs, true);
    for (let k = 0; k * bs < disc.length; k++) { const b = disc.subarray(k * bs, (k + 1) * bs); if (b.some((v) => v)) { h[8 + k] = 1; const f = new Uint8Array(bs); f.set(b); bl.push(f); } } img = Buffer.concat(bl); }
  writeFileSync(dir + 'disc.iso', img); writeFileSync(dir + 'main.c', HARNESS);
  execFileSync(CC, [...CCA, '-O2', '-w', '-ffp-contract=off', '-I' + dir, '-I' + root + 'native', '-o', dir + 'game', ...readdirSync(dir).filter((f) => f.endsWith('.c')).map((f) => dir + f), ...RT, '-lm'], { stdio: 'inherit' });
  const r = spawnSync([...RUN, dir + 'game'][0], [...RUN, dir + 'game'].slice(1).concat([dir + 'disc.iso', ...args]), { encoding: 'utf8', timeout: 30000 });
  const [reason, exceptions, switches, threads, lossy, rfiJumps, interp, r3, ...mem] = (r.stdout ?? '').trim().split('|');
  const res = { reason, exceptions: +exceptions, switches: +switches, threads: +threads, lossy: +lossy, rfiJumps: +rfiJumps, interp: +interp, r3: parseInt(r3, 16), mem: mem.map((v) => parseInt(v, 16)) };
  const ok = r.status === 0 && check(res); if (!ok) fails++;
  console.log(`native ${name}: ${ok ? 'OK' : `WRONG (exit ${r.status ?? r.signal})\n${r.stderr}`} ${JSON.stringify(res)}`);
}
const la = (A, r, l) => A.w(() => (15 << 26) | (r << 21) | ((A.addr(l) >>> 16) & 0xffff)).w(() => (24 << 26) | (r << 21) | (r << 16) | (A.addr(l) & 0xffff));
const poke = (words, base) => words.map((w, k) => `w${x(base + 4 * k)}=${x(w)}`);

{ // disc boot + recursion; low memory as the boot ROM leaves it
  const A = new Asm(0x80003100);
  A.label('main').li(3, 10).mflr(0).stw(0, 4, 1).stwu(1, -16, 1).bl('fact').addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr();
  A.label('fact').mflr(0).stw(0, 4, 1).stwu(1, -16, 1).stw(31, 12, 1).mr(31, 3).cmpwi(0, 3, 1).ble(0, 'f1').addi(3, 3, -1).bl('fact').mullw(3, 3, 31).b('fout')
    .label('f1').li(3, 1).label('fout').lwz(31, 12, 1).addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr();
  const dol = makeDol([[A.base, A.words(), true]], A.base);
  for (const ciso of [false, true]) run(ciso ? 'boot-ciso' : 'boot', { dol, ciso, args: ['p80000028'] }, (r) => r.reason === 'guest entry function returned' && r.r3 === 3628800 && r.mem[0] === 0x01800000 && r.interp === 0);
}
{ // code at 0x7F000000 (vmtext.bin): calls in and out, a constant read from the code, and physical addresses still mean RAM
  const A = new Asm(0x80003100), V = new Asm(0x7f000000);
  V.mflr(0).stw(0, 4, 1).stwu(1, -16, 1).w(((18 << 26) | ((0x80003200 - 0x7f00000c) & 0x3fffffc) | 1) >>> 0).li32(5, 0x7f000040).lwz(4, 0, 5).add(3, 3, 4).li32(5, 0x00001000).stw(3, 0, 5).addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr();
  const vw = V.words(); while (vw.length < 16) vw.push(0); vw.push(0x1234); const vb = new Uint8Array(4 * vw.length); vw.forEach((w, k) => new DataView(vb.buffer).setUint32(4 * k, w));
  A.mflr(0).stw(0, 4, 1).stwu(1, -16, 1).w(((18 << 26) | ((0x7f000000 - 0x8000310c) & 0x3fffffc) | 1) >>> 0).addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr();
  const C = new Asm(0x80003200); C.li(3, 1).blr();
  run('vmtext', { dol: makeDol([[A.base, A.words(), true], [C.base, C.words(), true]], A.base), vm: vb, args: ['p80001000'] }, (r) => r.reason === 'guest entry function returned' && r.r3 === 0x1235 && r.mem[0] === 0x1235 && r.interp === 0);
}
{ // byte-reversed loads and stores, compiled and interpreted (code reached by a jump into the middle of a function runs in the interpreter)
  const A = new Asm(0x80003100), body = (B) => B.li32(9, 0x80001000).li32(4, 0x11223344).stw(4, 0, 9).li(10, 4).X(534, 5, 0, 9).X(790, 6, 0, 9).X(662, 4, 9, 10).li(10, 8).X(918, 4, 9, 10).stw(5, 12, 9).stw(6, 16, 9);
  body(A); A.blr();
  const args = [4, 8, 12, 16].map((o) => 'p' + x(0x80001000 + o)), ok = (r) => r.reason === 'guest entry function returned' && r.mem.map(x).join() === '44332211,44330000,44332211,2211';
  run('byte-reversed', { dol: makeDol([[A.base, A.words(), true]], A.base), args }, (r) => ok(r) && r.interp === 0);
  const M = new Asm(0x80003100), D = new Asm(0x80100000); M.li32(12, 0x80100000).mtctr(12).XL(528, 20, 0, 0); body(D); D.blr();      // code in a data section: interpreted
  run('byte-reversed-interp', { dol: makeDol([[M.base, M.words(), true], [D.base, D.words(), false]], M.base), args }, (r) => ok(r) && r.interp === 1);
}
{ // functions split in the wrong places (a guessed entry in the middle of a loop) still compute the same
  const A = new Asm(0x80003100);
  A.li(3, 0).li(4, 10).label('outer').li(5, 7).label('inner').add(3, 3, 5).label('mid').addi(5, 5, -1).cmpwi(0, 5, 0).bgt(0, 'inner').label('tail').addi(4, 4, -1).cmpwi(0, 4, 0).bgt(0, 'outer').li(6, 0x55).add(3, 3, 6).blr();
  for (const e of [[], ['mid'], ['inner'], ['tail', 'mid'], ['outer', 'inner', 'mid', 'tail']]) run('split-' + (e.join('-') || 'none'), { dol: makeDol([[A.base, A.words(), true]], A.base), extra: e.map((l) => A.addr(l)) }, (r) => r.reason === 'guest entry function returned' && r.r3 === 280 + 0x55);
}
{ // interrupts: vector in RAM (interpreted) rfi-jumps into the handler; the handler's rfi (in a callee) returns to the loop
  const V = new Asm(0x80000500); V.X(339, 22, 26, 0).li32(20, 0x80003400).X(467, 20, 26, 0).XL(50, 0, 0, 0);
  const M = new Asm(0x80003100);
  M.label('main').li32(9, 0xcc003004).li(3, 0x100).stw(3, 0, 9).li32(9, 0xcc002030).lis(3, 0x1000).stw(3, 0, 9).X(83, 3, 0, 0).D(24, 3, 3, 0x8000).X(146, 3, 0, 0).mflr(30);
  la(M, 5, 'wait'); M.mtlr(5).li32(8, 0x80001000).label('wait').lwz(4, 0, 8).cmpwi(0, 4, 3).blt(0, 'wait').mtlr(30).blr();
  const H = new Asm(0x80003400);
  H.li32(20, 0x80001000).lwz(21, 0, 20).addi(21, 21, 1).stw(21, 0, 20).li32(20, 0xcc002030).lis(21, 0x1000).stw(21, 0, 20).X(467, 22, 26, 0).bl('load').li32(20, 0x80001010).li(21, 0xbad).stw(21, 0, 20).blr().label('load').XL(50, 0, 0, 0);
  run('interrupts', { dol: makeDol([[M.base, M.words(), true], [H.base, H.words(), true]], M.base), extra: [H.base], args: [...poke(V.words(), 0x80000500), 'p80001000', 'p80001010'] },
    (r) => r.reason === 'guest entry function returned' && r.mem[0] === 3 && r.mem[1] === 0 && r.exceptions === 3 && r.rfiJumps === 3 && r.lossy === 0);
}
{ // interrupts inside a real-mode call: when a handler returns, the outer frame must be the current one again; FPRs survive the handler
  const V = new Asm(0x80000500); V.X(339, 22, 26, 0).li32(20, 0x80003400).X(467, 20, 26, 0).XL(50, 0, 0, 0);
  const lfd = (d, o, a) => (50 << 26) | (d << 21) | (a << 16) | o, stfd = (d, o, a) => (54 << 26) | (d << 21) | (a << 16) | o;
  const M = new Asm(0x80003100);
  M.label('main').li32(9, 0xcc003004).li(3, 0x100).stw(3, 0, 9).li32(9, 0xcc002030).lis(3, 0x1000).stw(3, 0, 9).li32(8, 0x80001000).w(lfd(5, 0x20, 8)).mflr(29).li(28, 3); la(M, 27, 'cfg');
  M.label('again').mr(3, 27).bl('real').addi(28, 28, -1).cmpwi(0, 28, 0).bne(0, 'again').w(stfd(5, 0x28, 8)).mtlr(29).blr();
  M.label('real').rlwinm(3, 3, 0, 2, 31).X(467, 3, 26, 0).X(83, 4, 0, 0).rlwinm(4, 4, 0, 28, 25).X(467, 4, 27, 0).XL(50, 0, 0, 0);
  M.label('cfg').mflr(26).X(83, 3, 0, 0).D(24, 3, 3, 0x8000).X(146, 3, 0, 0).lwz(4, 0, 8).addi(5, 4, 3).label('wait').lwz(4, 0, 8).cmpw(0, 4, 5).blt(0, 'wait')
    .X(83, 3, 0, 0).rlwinm(3, 3, 0, 17, 15).X(146, 3, 0, 0).X(467, 26, 26, 0).X(83, 4, 0, 0).D(24, 4, 4, 0x30).X(467, 4, 27, 0).XL(50, 0, 0, 0);
  const H = new Asm(0x80003400);
  H.li32(20, 0x80001000).lwz(21, 0, 20).addi(21, 21, 1).stw(21, 0, 20).w(lfd(5, 0x30, 20)).li32(20, 0xcc002030).lis(21, 0x1000).stw(21, 0, 20).X(467, 22, 26, 0).XL(50, 0, 0, 0);
  run('nested-frames', { dol: makeDol([[M.base, M.words(), true], [H.base, H.words(), true]], M.base), extra: [H.base], args: [...poke(V.words(), 0x80000500), 'w80001020=40490fdb', 'w80001024=12345678', 'w80001030=1', 'p80001000', 'p80001028', 'p8000102c'] },
    (r) => r.reason === 'guest entry function returned' && r.mem[0] === 9 && r.mem[1] === 0x40490fdb && r.mem[2] === 0x12345678 && r.exceptions === 9 && r.rfiJumps === 12 && r.lossy === 0);
}
{ // OS real-mode call: rfi to a physical address with the MMU off, the callee returns with rfi to LR
  const M = new Asm(0x80003100);
  M.label('main').mflr(0).stw(0, 4, 1).stwu(1, -16, 1); la(M, 3, 'cfg');
  M.bl('real').li32(8, 0x80001000).lwz(4, 0, 8).addi(4, 4, 1).stw(4, 0, 8).stw(6, 4, 8).addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr();
  M.label('real').rlwinm(3, 3, 0, 2, 31).X(467, 3, 26, 0).X(83, 4, 0, 0).rlwinm(4, 4, 0, 28, 25).X(467, 4, 27, 0).XL(50, 0, 0, 0);
  M.label('cfg').li(6, 9).mflr(3).X(467, 3, 26, 0).X(83, 4, 0, 0).D(24, 4, 4, 0x30).X(467, 4, 27, 0).XL(50, 0, 0, 0);
  run('real-mode', { dol: makeDol([[M.base, M.words(), true]], M.base), args: ['p80001000', 'p80001004'] }, (r) => r.reason === 'guest entry function returned' && r.mem[0] === 1 && r.mem[1] === 9);
}
for (const irq of [false, true]) { // two threads hand over with OSSaveContext / OSLoadContext, same program as the wasm test
  const { dol, threadB, handler, vector } = buildPingPong(irq);
  run(irq ? 'threads-irq' : 'threads', { dol, extra: [threadB, handler], args: [`w800000d4=${x(CA)}`, `m=${irq ? '9032' : '1032'}`, ...(irq ? [`w${x(CB + 0x19c)}=9032`, ...poke(vector, 0x80000500)] : []), `p${x(NA)}`, `p${x(NB)}`, `p${x(IRQ)}`, `p${x(IRQ + 8)}`] },
    (r) => r.reason === 'guest sc' && r.mem[0] === 5 && r.mem[1] === 5 && r.threads === 2 && r.switches === 10 && r.lossy === 0 && (!irq || r.mem[2] >= 5) && r.mem[3] === 0);
}
{ // preemption: every interrupt switches between two threads that sit in the SAME loop (same SRR0); r14 shadows each thread's counter
  const V = new Asm(0x80000500), H = new Asm(0x80003800), W = new Asm(0x80003100), save = [[0, 0], [1, 4], [2, 8]];
  V.X(467, 4, 16, 8).X(467, 3, 17, 8).lis(4, 0x8000).lwz(4, 0xd4, 4).D(47, 5, 4, 20); for (const [r, o] of save) V.stw(r, o, 4);
  V.X(339, 3, 17, 8).stw(3, 12, 4).X(339, 3, 16, 8).stw(3, 16, 4).X(19, 3, 0, 0).stw(3, 0x80, 4).mflr(3).stw(3, 0x84, 4).X(339, 3, 9, 0).stw(3, 0x88, 4).X(339, 3, 1, 0).stw(3, 0x8c, 4)
    .X(339, 3, 26, 0).stw(3, 0x198, 4).X(339, 3, 27, 0).stw(3, 0x19c, 4).li32(3, 0x80003800).X(467, 3, 26, 0).XL(50, 0, 0, 0);
  H.li32(20, IRQ).lwz(21, 0, 20).addi(21, 21, 1).stw(21, 0, 20).li32(20, 0xcc002030).lis(21, 0x1000).stw(21, 0, 20)
    .D(26, 4, 4, (CA ^ CB) & 0xffff).lis(5, 0x8000).stw(4, 0xd4, 5)
    .lwz(3, 0x80, 4).w((31 << 26) | (3 << 21) | (0xff << 12) | (144 << 1)).lwz(3, 0x84, 4).mtlr(3).lwz(3, 0x88, 4).mtctr(3).lwz(3, 0x8c, 4).X(467, 3, 1, 0)
    .lwz(3, 0x198, 4).X(467, 3, 26, 0).lwz(3, 0x19c, 4).X(467, 3, 27, 0).lwz(0, 0, 4).lwz(1, 4, 4).lwz(2, 8, 4).D(46, 5, 4, 20).lwz(3, 12, 4).lwz(4, 16, 4).XL(50, 0, 0, 0);
  W.label('main').li32(9, 0xcc003004).li(3, 0x100).stw(3, 0, 9).li32(9, 0xcc002030).lis(3, 0x1000).stw(3, 0, 9).li32(8, NA).li(14, 0).li32(10, IRQ).X(83, 3, 0, 0).D(24, 3, 3, 0x8000).X(146, 3, 0, 0).b('work');
  W.label('work').li(14, 0).label('loop').lwz(7, 0, 8).cmpw(0, 7, 14).bne(0, 'bad').addi(7, 7, 1).stw(7, 0, 8).addi(14, 14, 1).lwz(6, 0, 10).cmpwi(0, 6, 40).blt(0, 'loop').w(0x44000002).blr()
    .label('bad').li(5, 0xbad).stw(5, 8, 10).w(0x44000002).blr();
  run('preemption', { dol: makeDol([[W.base, W.words(), true], [H.base, H.words(), true]], W.base), extra: [H.base, W.addr('work')],
    args: [`w800000d4=${x(CA)}`, `w${x(CB + 0x20)}=${x(NB)}`, `w${x(CB + 0x28)}=${x(IRQ)}`, `w${x(CB + 0x198)}=${x(W.addr('work'))}`, `w${x(CB + 0x19c)}=9032`, ...poke(V.words(), 0x80000500), `p${x(NA)}`, `p${x(NB)}`, `p${x(IRQ)}`, `p${x(IRQ + 8)}`] },
    (r) => r.reason === 'guest sc' && r.mem[0] > 1000 && r.mem[1] > 1000 && r.mem[2] === 40 && r.mem[3] === 0 && r.threads === 2 && r.switches === 40 && r.lossy === 0);
}
{ // a program that keeps returning to a stale LR must still be stopped by the time limit
  const A = new Asm(0x80003100); A.label('main').bl('f').blr().label('f').blr();
  run('stale-return', { dol: makeDol([[A.base, A.words(), true]], A.base) }, (r) => r.reason === 'time limit');
}
{ // switch statement through a jump table in the data section: must run as generated code, not in the interpreter; plus locked cache + its DMA
  const A = new Asm(0x80003100), T = 0x80010000;
  A.label('main').li(31, 0).li(30, 0).label('next').li32(9, T).M(21, 30, 8, 2, 0, 29).X(23, 7, 9, 8).mtctr(7).bctr()
    .label('c0').addi(31, 31, 1).b('end').label('c1').addi(31, 31, 0x10).b('end').label('c2').addi(31, 31, 0x100).label('c3').addi(31, 31, 0x1000)
    .label('end').addi(30, 30, 1).cmpwi(0, 30, 4).blt(0, 'next')
    .li32(4, 0xe0000040).stw(31, 4, 4).li32(5, 0x80001000).X(467, 5, 922 & 31, 922 >> 5).li32(5, 0xe0000040 | 4 | 2).X(467, 5, 923 & 31, 923 >> 5).lwz(6, 4, 4).stw(6, 0x100, 0).w(0x44000002).blr();
  const dol = makeDol([[A.base, A.words(), true], [T, ['c0', 'c1', 'c2', 'c3'].map((l) => A.addr(l)), false]], A.base);
  run('switch', { dol, args: ['p80001004', 'p80000100', 'p80000044'] }, (r) => r.reason === 'guest sc' && r.mem[0] === 0x2111 && r.mem[1] === 0x2111 && r.mem[2] === 0 && r.interp === 0);
}
{ // REL module: linked image in RAM on the OS module list, called through its load address; it uses its own data, a switch and a DOL function
  const ID = 5, LOAD = 0x80500000, D = new Asm(0x80003100), hdr = 0x40, tOff = 0x80, dOff = 0x180;
  const la32 = (A, r, v) => A.li32(r, v);
  la32(D, 9, 0x800030c8); la32(D, 3, LOAD); D.stw(3, 0, 9); la32(D, 5, LOAD + tOff); D.li(3, 1).mtctr(5).bctrl().mr(31, 3); la32(D, 5, LOAD + tOff); D.li(3, 0).mtctr(5).bctrl().add(3, 3, 31).w(0x44000002).blr();
  D.label('triple').mullw(3, 3, 4).blr();
  const build = (dataAddr, triple, textAddr) => { const A = new Asm(textAddr); // f(n): return triple(data[4 + n]) via switch(n) + own bl
    A.label('f').mflr(0).stw(0, 4, 1).stwu(1, -16, 1).w((15 << 26) | (9 << 21) | (((dataAddr + 0x8000) >>> 16) & 0xffff)).w((14 << 26) | (9 << 21) | (9 << 16) | (dataAddr & 0xffff))
      .M(21, 3, 8, 2, 0, 29).X(23, 7, 9, 8).mtctr(7).bctr().label('k0').lwz(3, 8, 9).b('go').label('k1').lwz(3, 12, 9).label('go').bl('g').addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr()
      .label('g').li(4, 3).w((pc) => (18 << 26) | ((triple - pc) & 0x03fffffc)); return A; };
  const image = (linked) => { const A = linked ? build(LOAD + dOff, D.addr('triple'), LOAD + tOff) : build(0, 0, 0), u = new Uint8Array(0x300), d = new DataView(u.buffer), b = linked ? LOAD : 0;
    A.words().forEach((w, k) => d.setUint32(tOff + 4 * k, w)); [A.addr('k0'), A.addr('k1'), 100, 11].forEach((w, k) => d.setUint32(dOff + 4 * k, linked || k > 1 ? w : 0));
    d.setUint32(0, ID); d.setUint32(0x0c, 3); d.setUint32(0x10, b + hdr); d.setUint32(hdr + 8, (b + tOff) | 1); d.setUint32(hdr + 12, A.words().length * 4); d.setUint32(hdr + 16, b + dOff); d.setUint32(hdr + 20, 16);
    if (!linked) { let p = 0x200; const rel = (o, t, s, a) => { d.setUint16(p, o); u[p + 2] = t; u[p + 3] = s; d.setUint32(p + 4, a); p += 8; }; d.setUint32(0x24, 0x200); d.setUint32(0x28, 0x1f0); d.setUint32(0x2c, 16);
      d.setUint32(0x1f0, ID); d.setUint32(0x1f4, p); rel(0, 202, 1, 0); rel(14, 6, 2, 0); rel(4, 4, 2, 0); rel(0, 202, 2, 0); rel(0, 1, 1, A.addr('k0')); rel(4, 1, 1, A.addr('k1')); rel(0, 203, 0, 0);
      d.setUint32(0x1f8, 0); d.setUint32(0x1fc, p); rel(0, 202, 1, 0); rel(A.pc - 4, 10, 0, D.addr('triple')); rel(0, 203, 0, 0); }
    return { u, A }; };
  const raw = image(false), prepare = (dir) => {
    mkdirSync(dir + 'in/rels/t', { recursive: true }); writeFileSync(dir + 'in/t.rel', raw.u);
    writeFileSync(dir + 'in/rels/t/symbols.txt', `f = .text:0x00000000; // type:function size:0x4\ng = .text:0x${x(raw.A.addr('g')).padStart(8, '0')}; // type:function size:0x8\n`);
    writeFileSync(dir + 'in/dol.txt', `triple = .text:0x${x(D.addr('triple'))}; // type:function size:0x8\n`);
    execFileSync('node', [root + 'tools/rel-c.mjs', dir + 'in', dir + 'in', dir + 'in/dol.txt', dir]);
  };
  run('rel', { dol: makeDol([[D.base, D.words(), true], [LOAD, image(true).u, false]], D.base), extra: [D.addr('triple')], prepare }, (r) => r.reason === 'guest sc' && r.r3 === 3 * 111 && r.interp === 0);
}
console.log(fails ? `${fails} native tests WRONG` : 'native tests OK'); process.exit(fails ? 1 : 0);
