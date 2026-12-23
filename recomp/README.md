# Nagi (formerly GC Recomp)

A PWA that recompiles GameCube PowerPC code to WebAssembly on the device. You bring your own disc image, so no Nintendo code or assets ship with the app.

## How it works

1. `src/disc.js` reads the disc header and pulls out `main.dol` (it never loads the whole disc into memory).
2. `src/recomp.js` finds functions by scanning for `bl` targets, splits each function into basic blocks, and emits one WebAssembly function per guest function. Control flow inside a function uses a block dispatcher.
3. `src/runtime.js` instantiates the module. Safari compiles it with its own optimizing compiler, which is how this avoids the iOS no-JIT rule. Indirect calls (`bctr`/`bctrl`) to addresses with no compiled function are compiled as fragments on demand.
4. `src/ppc.js` is a separate reference interpreter. It's used as ground truth: every test runs the same code on both and compares registers, CR, XER, CTR and memory.

Guest registers stay in wasm locals. Each function reloads and flushes only the registers it touches, around calls and returns.

## Status (v0.1)

- Integer Gekko instructions are done: arithmetic with carry, logic, rotates and shifts, compares, CR ops, loads and stores including update and indexed forms, lmw/stmw, dcbz, SPRs, and every branch form.
- Tests: hand-written programs (recursion, CTR loops, sort, 64-bit add, jump-table switch, function pointers) plus differential fuzzing. 6,000+ random programs pass with three different seeds.
- The PWA reads an ISO, recompiles it in a Worker, and reports how much is supported and which instructions are still missing.

## Next stages

1. FPU and paired singles (lfs/lfd/stfs, ps_*, psq_l/psq_st with GQR). Almost every game needs these first.
2. Memory-mapped hardware: route 0xCC00xxxx and 0xCD00xxxx accesses to host handlers (VI, PI, SI pads, DSP, DI, EXI, AI).
3. OS threads: GameCube games switch contexts with OSSwitchContext, so it needs HLE or coroutine support.
4. Graphics: a GX FIFO decoder plus TEV-to-WGSL translation on WebGPU. Reuse Ube/Dolphin's TEV shader generator.
5. Audio: DSP HLE through an AudioWorklet.
6. Size and speed: call shared helpers for byte-swapped loads, cache compiled modules in OPFS, and add per-game config files (function list, patches).

## Commands

    npm test              # fuzz + disc tests (Node)
    python3 -m http.server 8765 & npm run test:browser   # headless Chrome end-to-end
