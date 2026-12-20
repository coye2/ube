# GC Recomp — handoff

GameCube static recompiler (PowerPC → WebAssembly) running as a PWA on iPhone Safari. The user picks their own
disc image once; it is saved on the device and booted automatically. Lives on branch `recomp` of `coye2/ube`, folder `recomp/`.
Goal: boot The Legend of Zelda: The Wind Waker (GZLE01) on an iPhone 14, then get graphics on screen via Ube's GX/WebGPU renderer.

## How a change reaches the phone (fully automatic)
1. Push to `recomp` (paths `recomp/**`).
2. GitHub Actions `.github/workflows/recomp-deploy.yml`: runs all tests → builds the bundle → gets a one-run Cloudflare
   token from kinako (`https://cfterm.pwr97pnmkn.workers.dev/deploy-token`, GitHub OIDC; kinako trusts exactly this
   workflow on this branch, see `coye2/cf-term` worker.js `DEPLOY_WORKFLOWS`) → `wrangler deploy` of `recomp/deploy`
   → posts a `recomp-deploy` row to D1.
3. The page https://ube-recomp.pwr97pnmkn.workers.dev/ (open in Safari, foreground) polls `/__recomp/build`, reloads
   on a new build, runs the lab tests, boots the saved game for 20 s, and POSTs both reports to `/__recomp/report`.
4. Reports land in Cloudflare D1 **ube-reports** (id `4bd60fb8-161b-4363-a939-c802c1db3787`), table
   `reports(id, at, run, kind, body)`, kinds `recomp-deploy`, `recomp-lab`, `recomp-probe`, `recomp-error`.
   `json_extract(body,'$.text')` is the human-readable report. Read it there instead of asking for screenshots.
   The user only keeps the page open (iOS pauses background tabs). Don't make them run manual test rounds.

## Commands (in `recomp/`)
- `npm test` — fuzz (`test/run.mjs`), disc/boot/interrupt tests, device tests, thread tests (Node, worker_threads).
- `node test/bench.mjs 930000` — size/memory benchmark at Wind Waker scale.
- `node tools/build-worker.mjs` — builds `deploy/site.js` (generated, embeds all files + build stamp).
- Local browser check: serve `deploy/worker.js` with a tiny Node HTTP wrapper and use `test/browser-test.mjs` (CDP, `?lab` / `?selftest`).

## Architecture (src/)
- `ppc.js` — decoder, **reference interpreter** (ground truth for tests), DOL loader, memory layout:
  CPU state at linear address 0 (GPRs, LR/CTR/CR/XER, MSR, FPSCR, FPRs @0x200, SPRs @0x400, tick @0x1800,
  RESUME @0x1804, thread ctrl @0x1C00), guest RAM at 0x10000 (`phys(a)`), locked cache, ARAM, shared-state area.
- `fpu.js` — FPU + paired-single semantics for the interpreter (Gekko rules: single ops fill ps0/ps1, quantized psq).
- `recomp.js` — the recompiler. Functions found by `bl` scan; basic blocks + br_table dispatcher; guest registers live
  in memory (no save/restore at calls); small per-module helpers (`ld32`, `st32`, `cmps`, `setcr`, `sraw`…; loads/stores
  route 0xCCxxxxxx to the hardware model). Every call return site and loop target is a **resume site**: a pending
  RESUME pc makes frames return until one jumps there (thread switch back, rfi unwind). Backward branches call
  `bump`, which periodically gives the host a `tick` (interrupts, time limit). Chunks of ~120k instructions per module,
  all sharing one funcref table (cross-module calls via call_indirect).
- `recomp-fpu.js` — FPU/paired-single emission (mirrors fpu.js).
- `wasm.js` — minimal wasm binary builder (tables, elem segments, shared memory import).
- `runtime.js` — owns memory, compiles chunks (`compileAllAsync`), on-demand fragments (`icall`, also for code copied
  into RAM), interrupts (`checkInterrupts`/`exception`), **rfi semantics** (frames stack: 'exc' and 'jump'; an rfi to a
  frame's pc unwinds to it; otherwise it's a jump, or a thread switch), thread handoff (`threadSwitch`), shared state
  (`saveShared`/`loadShared` serialize hw + stats between thread workers).
- `threads.js` — one Web Worker per OS context over shared memory (`runThreaded` coordinator, `threadMain`). Exactly one
  runs at a time (`S_RUN` + Atomics). Needs COOP/COEP (set by deploy/worker.js).
- `hw.js` — hardware model: EXI (RTC, SRAM w/ checksums, UART console capture), DI (sync disc reads, .ciso aware,
  read log), ARAM DMA (starts on the count's low-half write!), DSP reset/halt handshake mail, VI retrace @60 Hz,
  PI interrupt cause derived from device status bits, GX FIFO currently only counted.
- `disc.js` — ISO/CISO reading (async + sync), format errors. `boot.js` — BS2-style low-memory setup, probe, report
  (hot loop disassembly, stack trace with call targets + referenced strings, FST-named disc reads, OS thread dump,
  CPU→DSP mail log, per-second timeline).
- Page: `index.html` (auto-run, reports, wake lock, build polling, Copy report), `worker.js` (compile + boot
  coordinator, OPFS game storage), `thread-worker.js`, `lab-worker.js`, `sw.js`.

## Testing rules that caught real bugs
- Differential fuzzing vs the interpreter (integer + FP). Mutation-check new tests (break the code, see them fail).
- Reproduce phone failures in Node first (`test/disc-test.mjs`, `test/threads-prog.js`), then ship.
- NaN sign/payload may legitimately differ per platform; the fuzzer tolerates that only for NaNs.
- Watch signed/unsigned: JS `a & ~3` on 0x8xxxxxxx is negative → always `>>> 0` before comparing addresses.

## Where boot stands (Wind Waker, build 664d4b8)
Boots through OS init, EXI, DSP init, ARAM check, real-mode BAT setup, 13 threads (~278 switches), interrupts, disc
reads (RELS.arc, framework.str, Audiores/JaiInit.aaf, JaiSeqs.arc), REL actor modules link. Then all threads wait
after ~5 s; only VI interrupts continue. GX FIFO stuck at 8,260 bytes (no frames). Main thread sleeps at
80018108 → 803059d0. Suspect: audio (JAudio) waits for the DSP ucode (Wind Waker uses the "Zelda" ucode) to boot and
mail back (SDK DSP task mails 0xDCD10000…). The latest report adds a thread dump and the CPU→DSP mail log to confirm.

## Next steps
1. Read the newest `recomp-probe` row; confirm who waits on what (threads section + DSP mail).
2. If DSP: HLE the SDK DSP task protocol (DSPAddTask boot mails → reply 0xDCD10000 + DSPINT), then the Zelda ucode's
   command/sync mails (see Dolphin `ZeldaUCode`), producing silence first. AI DMA interrupts (AID) at the right rate.
3. GX: decode the FIFO (CP/XF/BP commands) and feed Ube's existing GX→WebGPU renderer (Ube = fork of
   alishobeiri/gamecube-webgpu) → first visible frame; VI/XFB copy-out.
4. SI controller input (touch controls), then performance (cache guest regs in locals per block; output size).
5. Not modelled yet: FPSCR exception bits/CR1 for float Rc, exact fres/frsqrte tables, fused multiply-add rounding,
   memory cards (EXI EXT=0), IPL ROM fonts, MMIO beyond the listed devices.

## User preferences
Keep usage lean (small steps, no big exploratory runs without asking). Automate testing and result collection; never ask
them to run manual A/B rounds or copy-paste. PowerShell on their PC goes through their app Takumi. Phone: iPhone 14, Safari.
