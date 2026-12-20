// Test suite (Node CLI via run.mjs, Safari via the ?lab page): hand-written programs +
// differential fuzzing of the recompiler against the reference interpreter.
let log = console.log;
import { Asm } from './asm.js';
import { Runtime } from '../src/runtime.js';
import { Interp, STATE, S, RAM_MASK, phys, decode } from '../src/ppc.js';
import { Hardware } from '../src/hw.js';

const SENTINEL = 0x80fffff0, STACK = 0x80400000, DATA = 0x80200000;
let pass = 0, fail = 0;
const hex = (v) => '0x' + (v >>> 0).toString(16);

function makePair(words, base, entries, chunkInsns) {
  const rt = new Runtime({ onUnimpl: (pc, w) => { throw new Error(`unimpl ${hex(w)} @${hex(pc)}`); } });
  rt.loadRaw(base, words);
  const stats = rt.compileAll(entries, chunkInsns);
  const imem = new Uint8Array(rt.memory.buffer.byteLength);
  const idv = new DataView(imem.buffer);
  words.forEach((w, k) => idv.setUint32(phys(base + 4 * k), w));
  const ihw = new Hardware();
  return { rt, interp: new Interp(imem, { mmioRead: (a, s) => ihw.read(a, s), mmioWrite: (a, s, v) => ihw.write(a, s, v) }), stats, ihw };
}

function runBoth(pair, entry, regs, data = null) {
  const { rt, interp } = pair;
  if (data) { rt.u8.set(data, phys(DATA)); interp.m.set(data, phys(DATA)); }
  for (let k = 0; k < 32; k++) { rt.reg(k, regs[k] ?? 0); interp.r[k] = regs[k] ?? 0; }
  for (const [n, v] of [['LR', SENTINEL], ['CTR', regs.ctr ?? 0], ['CR', regs.cr ?? 0], ['XER', regs.xer ?? 0]]) rt.spr(n, v);
  interp.lr = SENTINEL; interp.ctr = (regs.ctr ?? 0) >>> 0; interp.cr = (regs.cr ?? 0) >>> 0; interp.xer = (regs.xer ?? 0) >>> 0;
  const isNaN64 = (b) => (b & 0x7ff0000000000000n) === 0x7ff0000000000000n && (b & 0xfffffffffffffn) !== 0n;
  for (let k = 0; k < 32; k++) for (let sl = 0; sl < 2; sl++) {
    const b = regs.fpr?.[k * 2 + sl] ?? 0n; rt.fpr(k, sl, b); sl ? interp.f.sb1(k, b) : interp.f.sb0(k, b);
  }
  for (let n = 0; n < 8; n++) { const g = regs.gqr?.[n] ?? 0; rt.gqr(n, g); new DataView(interp.m.buffer).setUint32(STATE + S.SPR + (912 + n) * 4, g, true); }
  rt.spr('FPSCR', regs.fpscr ?? 0); interp.fpscr = (regs.fpscr ?? 0) >>> 0;
  interp.pc = entry;
  interp.run(SENTINEL, 1e7);
  rt.call(entry);
  const diffs = [];
  for (let k = 0; k < 32; k++) if (rt.reg(k) !== interp.r[k]) diffs.push(`r${k}: wasm ${hex(rt.reg(k))} interp ${hex(interp.r[k])}`);
  for (const [n, v] of [['CTR', interp.ctr], ['CR', interp.cr], ['XER', interp.xer]])
    if (rt.spr(n) !== v >>> 0) diffs.push(`${n}: wasm ${hex(rt.spr(n))} interp ${hex(v)}`);
  for (let k = 0; k < 32; k++) for (let sl = 0; sl < 2; sl++) {
    const x = rt.fpr(k, sl), y = sl ? interp.f.b1(k) : interp.f.b0(k);
    if (x !== y && !(isNaN64(x) && isNaN64(y))) diffs.push(`f${k}.ps${sl}: wasm ${x.toString(16)} interp ${y.toString(16)}`);
  }
  if (rt.spr('FPSCR') !== interp.fpscr >>> 0) diffs.push(`FPSCR: wasm ${hex(rt.spr('FPSCR'))} interp ${hex(interp.fpscr)}`);
  if (data) for (let k = 0; k < data.length; k++) {
    const a = phys(DATA) + k;
    if (rt.u8[a] !== interp.m[a]) {
      // a float store of a NaN may differ only in the NaN's sign/payload (arithmetic NaNs are platform-defined in wasm)
      const nanAt = (m, j) => j >= 0 && ((m[j] & 0x7f) === 0x7f) && (m[j + 1] & 0x80) && ((m[j + 1] & 0x7f) | m[j + 2] | m[j + 3]);
      let nan = false; for (let j = a - 3; j <= a; j++) if (nanAt(rt.u8, j) && nanAt(interp.m, j)) nan = true;
      if (nan) continue;
      diffs.push(`mem+${k}: wasm ${rt.u8[a]} interp ${interp.m[a]}`); break;
    }
  }
  return diffs;
}

function check(name, diffs, extra = '') {
  if (diffs.length) { fail++; log(`FAIL ${name}${extra}\n  ` + diffs.slice(0, 6).join('\n  ')); }
  else pass++;
}

// ---------- hand-written programs ----------
function handPrograms() {
  const A = new Asm(0x80003000);
  // fact(n), recursive with a stack frame
  A.label('fact').mflr(0).stw(0, 4, 1).stwu(1, -16, 1).stw(31, 12, 1).mr(31, 3)
    .cmpwi(0, 3, 1).ble(0, 'f1').addi(3, 3, -1).bl('fact').mullw(3, 3, 31).b('fout')
    .label('f1').li(3, 1)
    .label('fout').lwz(31, 12, 1).addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr();
  // sum 1..n using CTR loop
  A.label('sum').mtctr(3).li(4, 0).li(5, 1).label('sl').add(4, 4, 5).addi(5, 5, 1).bdnz('sl').mr(3, 4).blr();
  // bubble sort words at r3, count r4
  A.label('sort').addi(4, 4, -1).label('outer').cmpwi(0, 4, 0).ble(0, 'sdone').li(5, 0).mr(6, 3)
    .label('inner').lwz(7, 0, 6).lwz(8, 4, 6).cmpw(0, 7, 8).ble(0, 'noswap').stw(8, 0, 6).stw(7, 4, 6)
    .label('noswap').addi(6, 6, 4).addi(5, 5, 1).cmpw(0, 5, 4).blt(0, 'inner').addi(4, 4, -1).b('outer')
    .label('sdone').blr();
  // 64-bit add (r3:r4) += (r5:r6)
  A.label('add64').addc(4, 4, 6).adde(3, 3, 5).blr();
  // switch through a jump table (bctr into the middle of a function)
  A.label('sw2').w(() => (15 << 26) | (12 << 21) | ((A.addr('tbl') >>> 16) & 0xffff))
    .w(() => (24 << 26) | (12 << 21) | (12 << 16) | (A.addr('tbl') & 0xffff))
    .rlwinm(0, 3, 2, 0, 29).X(23, 0, 12, 0).mtctr(0).bctr()
    .label('c0').li(3, 100).blr().label('c1').li(3, 201).blr().label('c2').li(3, 302).blr()
    .label('tbl').wordLabel('c0').wordLabel('c1').wordLabel('c2');
  // call through a function pointer: r3 = fact(r3) via bctrl, then +1
  A.label('fp').mflr(0).stw(0, 4, 1).stwu(1, -16, 1)
    .w(() => (15 << 26) | (12 << 21) | ((A.addr('fact') >>> 16) & 0xffff))
    .w(() => (24 << 26) | (12 << 21) | (12 << 16) | (A.addr('fact') & 0xffff))
    .mtctr(12).bctrl().addi(3, 3, 1).addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr();
  // strlen + halfword sign handling
  A.label('strlen').addi(4, 3, -1).label('sl2').D(35, 5, 4, 1).cmpwi(0, 5, 0).bne(0, 'sl2').subf(3, 3, 4).lha(6, 0, 7).lhz(8, 0, 7).blr();

  // hardware register + locked cache: write a DI register, read it back (also as halfword/byte), use 0xE0000000
  A.label('hw').li32(9, 0xcc006008).stw(3, 0, 9).lwz(4, 0, 9).lhz(5, 2, 9).lbz(6, 3, 9).li32(10, 0xe0000100)
    .stw(4, 0, 10).lwz(7, 0, 10).li32(11, 0xcc008000).stw(3, 0, 11).w((52 << 26) | (1 << 21) | (11 << 16)).blr();
  // cross-module direct call: r3 = sum(r3) + sum(r3)
  A.label('twice').mflr(0).stw(0, 4, 1).stwu(1, -16, 1).stw(31, 12, 1).mr(31, 3).bl('sum').mr(4, 3).stw(4, 8, 1)
    .mr(3, 31).bl('sum').lwz(4, 8, 1).add(3, 3, 4).lwz(31, 12, 1).addi(1, 1, 16).lwz(0, 4, 1).mtlr(0).blr();
  const words = A.words();
  const L = (n) => A.addr(n);
  const pair = makePair(words, A.base, ['fact', 'sum', 'sort', 'add64', 'sw2', 'fp', 'strlen', 'twice', 'hw'].map(L), 1);
  log('hand programs: ' + pair.stats.modules + ' modules');
  log('hand programs compiled:', JSON.stringify({ ...pair.stats, unimplemented: Object.fromEntries(pair.stats.unimplemented) }));

  const reg = (o) => { const r = []; r[1] = STACK; Object.assign(r, o); return r; };
  for (const n of [0, 1, 5, 10, 12]) check(`fact(${n})`, runBoth(pair, L('fact'), reg({ 3: n })));
  pair.rt.reg(3) === 479001600 || check('fact(12) value', ['wrong value ' + pair.rt.reg(3)]);
  for (const n of [1, 7, 1000]) check(`sum(${n})`, runBoth(pair, L('sum'), reg({ 3: n })));
  const arr = new Uint8Array(64); const adv = new DataView(arr.buffer);
  [9, -3, 77, 0, 12, -50, 1000, 4, 4, 2, 31, -1, 8, 6, 5, 3].forEach((v, k) => adv.setInt32(k * 4, v));
  check('sort', runBoth(pair, L('sort'), reg({ 3: DATA, 4: 16 }), arr));
  check('add64', runBoth(pair, L('add64'), reg({ 3: 1, 4: 0xffffffff, 5: 2, 6: 5 })));
  for (const n of [0, 1, 2]) check(`switch(${n})`, runBoth(pair, L('sw2'), reg({ 3: n })));
  check('funcptr', runBoth(pair, L('fp'), reg({ 3: 6 })));
  check('cross-module call', runBoth(pair, L('twice'), reg({ 3: 10 })));
  pair.rt.reg(3) === 110 || check('twice value', ['wrong value ' + pair.rt.reg(3)]);
  check('hardware regs + locked cache', runBoth(pair, L('hw'), reg({ 3: 0x12345678 })));
  (pair.rt.reg(5) === 0x5678 && pair.rt.reg(6) === 0x78 && pair.rt.reg(7) === 0x12345678 && pair.rt.hw.fifoBytes === 8) || check('hw values', ['wrong: ' + [5, 6, 7].map((k) => pair.rt.reg(k).toString(16)) + ' fifo ' + pair.rt.hw.fifoBytes]);
  const s = new Uint8Array(32); s.set(new TextEncoder().encode('GameCube!'), 0); s[20] = 0xff; s[21] = 0x80;
  check('strlen', runBoth(pair, L('strlen'), reg({ 3: DATA, 7: DATA + 20 }), s));
}

// ---------- differential fuzzing ----------
function rng(seed) { let x = seed >>> 0 || 1; return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x >>> 0; }; }

function fuzz(count, seed) {
  const R = rng(seed), rnd = (n) => R() % n, reg = () => rnd(31); // r31 = data base, never written
  const base = 0x80010000, A = new Asm(base), entries = [];
  const XO = [266, 40, 235, 10, 138, 202, 234, 8, 136, 200, 232, 104, 75, 11, 491, 459]; // arithmetic
  const XL = [28, 444, 316, 60, 412, 124, 476, 284, 24, 536, 792, 26, 922, 954];       // logical (rS,rA,rB)
  const CRO = [257, 129, 289, 225, 33, 449, 417, 193];
  for (let p = 0; p < count; p++) {
    entries.push(A.pc);
    const len = 8 + rnd(24), pend = [];
    for (let k = 0; k < len; k++) {
      // resolve pending forward branches landing here
      const here = `p${p}_${k}`; A.label(here);
      const t = rnd(20);
      if (t < 5) A.X(XO[rnd(XO.length)], reg(), rnd(32), rnd(32), rnd(2));
      else if (t < 9) { const xo = XL[rnd(XL.length)]; A.X(xo, rnd(32), reg(), xo === 26 || xo >= 922 ? 0 : rnd(32), rnd(2)); }
      else if (t < 10) A.X(824, rnd(32), reg(), rnd(32), rnd(2));                                 // srawi
      else if (t < 12) A.D([7, 8, 12, 13, 14, 15][rnd(6)], reg(), rnd(32), R());               // imm arith
      else if (t < 13) A.D([24, 25, 26, 27, 28, 29][rnd(6)], rnd(32), reg(), R());             // imm logical (rA dst)
      else if (t < 14) A.M([20, 21, 23][rnd(3)], rnd(32), reg(), rnd(32), rnd(32), rnd(32), rnd(2));
      else if (t < 15) rnd(2) ? A.D(rnd(2) ? 11 : 10, (rnd(8) << 2), rnd(32), R()) : A.X(rnd(2) ? 0 : 32, rnd(8) << 2, rnd(32), rnd(32));
      else if (t < 16) A.XL(CRO[rnd(CRO.length)], rnd(32), rnd(32), rnd(32));
      else if (t < 17) { const op = [32, 34, 40, 42, 36, 38, 44][rnd(7)]; A.D(op, op >= 36 ? rnd(32) : reg(), 31, rnd(60)); } // loads/stores
      else if (t < 18) rnd(2) ? A.X(19, reg(), 0, 0) : A.w((31 << 26) | (rnd(32) << 21) | (rnd(256) << 12) | (144 << 1)); // mfcr / mtcrf
      else if (t < 19) rnd(2) ? A.mtctr(rnd(32)) : A.X(467, rnd(32), 1, 0); // mtctr / mtxer
      else { // forward conditional branch (possibly decrementing CTR)
        const skip = 1 + rnd(4), bo = [4, 12, 16, 18, 0, 2, 8, 10, 20][rnd(9)], tgt = `p${p}_${Math.min(k + skip, len)}`;
        A.bc(bo, rnd(32), tgt);
      }
    }
    A.label(`p${p}_${len}`).blr();
  }
  const pair = makePair(A.words(), base, entries, 2000);
  log(`fuzz: ${count} programs, ${pair.stats.instructions} insns, wasm ${pair.stats.wasmBytes} bytes, translate ${pair.stats.translateMs}ms, compile ${pair.stats.wasmCompileMs}ms`);
  const data = new Uint8Array(128);
  for (let p = 0; p < count; p++) {
    const regs = []; for (let k = 0; k < 31; k++) regs[k] = rnd(4) ? R() : [0, 1, -1, 0x80000000, 31, 32, 33, 63][rnd(8)];
    regs[31] = DATA; regs.cr = R(); regs.xer = R() & 0xe0000000; regs.ctr = rnd(3) ? rnd(4) : R();
    for (let k = 0; k < data.length; k++) data[k] = R();
    check(`fuzz#${p}`, runBoth(pair, entries[p], regs, data), ` (seed ${seed})`);
  }
}

// ---------- floating point / paired-single fuzzing ----------
const f64bits = (x) => new DataView(new Float64Array([x]).buffer).getBigUint64(0, true);
const POOL = [0, -0, 1, -1, 0.5, 3.25, -7.75, 1e10, -1e-10, 255.9, 65535.5, -40000, 1e300, 1e-300, Infinity, -Infinity, NaN,
  2147483647.5, -2147483648.7, 2.5, 3.5, -2.5, 1 / 3, 1e-45, 3.4e38, 127.5, -128.5, 0.0078125];
function fuzzFp(count, seed) {
  const R = rng(seed), rnd = (n) => R() % n, f = () => rnd(32);
  const base = 0x80080000, A = new Asm(base), entries = [];
  const A63 = [18, 20, 21, 23, 25, 26, 28, 29, 30, 31], A59 = [18, 20, 21, 24, 25, 28, 29, 30, 31];
  const A4 = [10, 11, 12, 13, 14, 15, 18, 20, 21, 23, 24, 25, 26, 28, 29, 30, 31];
  const X63 = [12, 14, 15, 40, 72, 136, 264], X4 = [40, 72, 136, 264, 528, 560, 592, 624];
  const LDST = [48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 60, 61], LDSTX = [535, 567, 599, 631, 663, 695, 727, 759, 983];
  for (let p = 0; p < count; p++) {
    entries.push(A.pc);
    const len = 8 + rnd(24);
    for (let k = 0; k < len; k++) {
      A.label(`q${p}_${k}`);
      const t = rnd(24);
      if (t < 5) A.w((63 << 26) | (f() << 21) | (f() << 16) | (f() << 11) | (f() << 6) | (A63[rnd(A63.length)] << 1));
      else if (t < 8) A.w((59 << 26) | (f() << 21) | (f() << 16) | (f() << 11) | (f() << 6) | (A59[rnd(A59.length)] << 1));
      else if (t < 12) A.w((4 << 26) | (f() << 21) | (f() << 16) | (f() << 11) | (f() << 6) | (A4[rnd(A4.length)] << 1));
      else if (t < 14) { const is63 = rnd(2); A.w(((is63 ? 63 : 4) << 26) | (f() << 21) | (f() << 16) | (f() << 11) | ((is63 ? X63[rnd(X63.length)] : X4[rnd(X4.length)]) << 1)); }
      else if (t < 15) { const is63 = rnd(2); A.w(((is63 ? 63 : 4) << 26) | (rnd(8) << 23) | (f() << 16) | (f() << 11) | ((is63 ? [0, 32][rnd(2)] : [0, 32, 64, 96][rnd(4)]) << 1)); }
      else if (t < 18) { // D-form loads/stores; update forms use r29
        const op = LDST[rnd(LDST.length)], upd = [49, 51, 53, 55, 57, 61].includes(op), ra = upd ? 29 : 31;
        if (op >= 56) A.w((op << 26) | (f() << 21) | (ra << 16) | (rnd(2) << 15) | (rnd(8) << 12) | rnd(80));
        else A.w((op << 26) | (f() << 21) | (ra << 16) | rnd(80));
      } else if (t < 20) { // indexed: rB = r30 (small offset)
        if (rnd(2)) { const xo = LDSTX[rnd(LDSTX.length)]; A.w((31 << 26) | (f() << 21) | ((xo & 32 ? 29 : 31) << 16) | (30 << 11) | (xo << 1)); }
        else { const xo = [6, 7, 38, 39][rnd(4)]; A.w((4 << 26) | (f() << 21) | ((xo >= 38 ? 29 : 31) << 16) | (30 << 11) | (rnd(2) << 10) | (rnd(8) << 7) | (xo << 1)); }
      } else if (t < 21) [ // FPSCR ops
        () => A.w((63 << 26) | (f() << 21) | (583 << 1)), () => A.w((63 << 26) | (rnd(256) << 17) | (f() << 11) | (711 << 1)),
        () => A.w((63 << 26) | (f() << 21) | ([38, 70][rnd(2)] << 1)), () => A.w((63 << 26) | (rnd(8) << 23) | (rnd(16) << 12) | (134 << 1)),
      ][rnd(4)]();
      else A.bc([4, 12][rnd(2)], rnd(32), `q${p}_${Math.min(k + 1 + rnd(3), len)}`);
    }
    A.label(`q${p}_${len}`).blr();
  }
  const pair = makePair(A.words(), base, entries);
  log(`fp fuzz: ${count} programs, ${pair.stats.instructions} insns, unimplemented ${JSON.stringify(Object.fromEntries(pair.stats.unimplemented))}`);
  const data = new Uint8Array(160);
  for (let p = 0; p < count; p++) {
    const regs = [];
    regs[31] = DATA; regs[30] = rnd(40); regs[29] = DATA + 40;
    regs.cr = R(); regs.fpscr = R();
    regs.fpr = Array.from({ length: 64 }, () => rnd(5) === 0 ? BigInt(R()) << 32n | BigInt(R())
      : f64bits(rnd(3) ? POOL[rnd(POOL.length)] : Math.fround((R() / 0x1000000 - 128) * (rnd(2) ? 1 : 1e-3))));
    regs.gqr = Array.from({ length: 8 }, () => ([0, 4, 5, 6, 7][rnd(5)] << 16) | (rnd(64) << 24) | [0, 4, 5, 6, 7][rnd(5)] | (rnd(64) << 8));
    for (let k = 0; k < data.length; k++) data[k] = R();
    const dfs = runBoth(pair, entries[p], regs, data);
    check(`fpfuzz#${p}`, dfs, ` (seed ${seed})`);
    if (dfs.length && globalThis.process?.env?.DEBUG_FUZZ) {
      const end = entries[p + 1] ?? (entries[p] + 4 * 40);
      for (let a = entries[p]; a < end; a += 4) { const i = decode(pair.rt.read32(a), a); log(`  ${a.toString(16)} ${i.op} d${i.d} a${i.a} b${i.b} c${(i.w >>> 6) & 31} w${(i.w >>> 15) & 1} I${(i.w >>> 12) & 7} off${i.w & 0xfff}`); }
      log('  gqr ' + regs.gqr.map((g) => g.toString(16)).join(' '));
    }
  }
}

export function runSuite({ n = 400, seed = 12345, logger } = {}) {
  if (logger) log = logger;
  pass = 0; fail = 0;
  const t0 = Date.now();
  handPrograms();
  fuzz(n, seed);
  fuzzFp(n, seed + 1);
  return { pass, fail, ms: Date.now() - t0 };
}
