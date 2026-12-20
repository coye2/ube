// Size/memory benchmark: a synthetic "game" with a realistic instruction mix, about the size of
// a real GameCube DOL. Measures translate time, wasm size and peak memory (no execution).
// Usage: node --expose-gc test/bench.mjs [instructions=930000]
import { Asm } from './asm.js';
import { Runtime } from '../src/runtime.js';
const target = Number(process.argv[2] ?? 930000);
let x = 12345; const R = () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x >>> 0; }; const rnd = (n) => R() % n;
const A = new Asm(0x80003100), nfun = Math.ceil(target / 40);
for (let f = 0; f < nfun; f++) {
  A.label('f' + f).mflr(0).stw(0, 4, 1).stwu(1, -32, 1).stw(31, 28, 1).stw(30, 24, 1);
  const len = 20 + rnd(30);
  for (let k = 0; k < len; k++) {
    const t = rnd(100), r = () => 3 + rnd(10);
    if (t < 25) A.lwz(r(), rnd(64) * 4, 30 + rnd(2));
    else if (t < 35) A.stw(r(), rnd(64) * 4, 30 + rnd(2));
    else if (t < 50) A.addi(r(), r(), rnd(200) - 100);
    else if (t < 58) A.rlwinm(r(), r(), rnd(32), rnd(32), rnd(32));
    else if (t < 64) A.add(r(), r(), r());
    else if (t < 72) { A.cmpwi(0, r(), rnd(10)); A.label(`s${f}_${k}`); A.beq(0, `s${f}_${k}`); }
    else if (t < 80) A.bl('f' + rnd(nfun));
    else if (t < 88) A.w((48 << 26) | (rnd(16) << 21) | (31 << 16) | (rnd(64) * 4)); // lfs
    else if (t < 94) A.w((59 << 26) | (rnd(16) << 21) | (rnd(16) << 16) | (rnd(16) << 11) | (rnd(16) << 6) | (25 << 1)); // fmuls
    else A.w((52 << 26) | (rnd(16) << 21) | (31 << 16) | (rnd(64) * 4)); // stfs
  }
  A.lwz(31, 28, 1).lwz(30, 24, 1).addi(1, 1, 32).lwz(0, 4, 1).mtlr(0).blr();
}
const words = A.words();
const rss0 = process.memoryUsage().rss;
let peak = rss0; const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
const rt = new Runtime();
rt.loadRaw(A.base, words);
const t0 = Date.now();
const s = await (rt.compileAllAsync ? rt.compileAllAsync([A.addr('f0')], { onProgress: () => { peak = Math.max(peak, process.memoryUsage().rss); } }) : rt.compileAll([A.addr('f0')]));
peak = Math.max(peak, process.memoryUsage().rss); clearInterval(timer);
console.log(`${words.length} insns, ${s.functions} fns, wasm ${(s.wasmBytes / 1048576).toFixed(1)} MB (${(s.wasmBytes / words.length).toFixed(1)} B/insn), ` +
  `${s.modules ?? 1} module(s), total ${Date.now() - t0} ms, peak RSS +${((peak - rss0) / 1048576).toFixed(0)} MB`);
