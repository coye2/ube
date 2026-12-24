# Nagi (formerly GC Recomp) — handoff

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

## PC port (native Windows build) — status Dec 22
Same recompiler, C backend: `src/recomp-c.js` (`emitC`, `RT_H` = the `ppc_rt.h` header every generated file includes).
- Verified by differential fuzzing against the interpreter, compiled with gcc: `test/c-fuzz.mjs` (integer),
  `test/c-fuzz-fp.mjs` (FPU/paired singles; build with `-ffp-contract=off`). Both run in `npm test`.
- `tools/ww-c.mjs`: all of main.dol (13,758 functions from the decomp's `config/GZLE01/symbols.txt`, 821k insns) → C, 0 unsupported.
- `tools/rel-c.mjs <rels dir> <config/GZLE01> <symbols.txt> <out>`: all 415 RELs (1.04M insns, 25.5k functions).
  RELs are linked at run time, so relocated operands become `ppc_relbase(module, section) + addend`; REL code gets
  virtual addresses `0xA0000000 + (id << 20) + offset`; `rels_table.c` maps (module, offset) → function.
  Extract RELs: `dtk rarc extract orig/GZLE01/files/RELS.arc -o rels/` + `files/rels/*.rel` (Yaz0, decoded by the tool).
- Generated code calls the runtime through: `ppc_call` (indirect), `ppc_tick` (backward branches; interrupts),
  `ppc_rfi`, `ppc_sc`, `ppc_mftb`, `ppc_relbase`, `ppc_unimpl`. After any call / sc / mtmsr / tick it checks
  `c->resume` and jumps to the matching resume site (`RESUME_:` switch) or returns upward — same model as the wasm
  build (a context load can resume a thread at a call-return site).
- Game files for building: the phone uploaded main.dol, RELS.arc, rels/*.rel to D1 table `gamefiles` (private,
  write-only endpoint `/__recomp/file`); a decomp build (zeldaret/tww) from them matches byte-for-byte.

### Native runtime (`native/`, C) — **runs Wind Waker** (Dec 22: user's PC, GZLP01, 25 fps in real time)
- `runtime.c`: one host thread, one CPU state, **one fiber per OS thread** (`fiber.c`: Windows Fibers / ucontext). Polls,
  interrupts, rfi frames (`jump.h`; never __builtin_setjmp: broken on Win64 with clang), thread switches, function lookup (page table, filled on demand for loaded
  RELs by walking OSLink's module list at 0x800030C8; `icbi` drops stale entries), `ppc_relbase`, locked cache + its DMA,
  idle sleep, DOL/disc boot, `rt_report`. `rt.virtual_ms > 0` = virtual time, fully deterministic runs.
- `interp.c`: full interpreter for code without a generated function (exception vectors in RAM, jumps into the middle of
  a function). "interpreted calls" in the report should stay about equal to the interrupt count; much more = missed functions/labels.
- `hw.c`, `gx.c`: ports of `src/hw.js`, `src/gx.js`. `gx.c` hands whole draw calls to `on_draw` and frames to `on_frame`
  (nothing listens yet). `disc.c`: .iso/.gcm/.ciso, `rvz.c`: **.rvz (the user's disc is
  .rvz; use it directly, no converting)**, zstd or uncompressed, decoder vendored in `third_party/`. `main.c`: `game <disc> [--seconds N] [--virtual]`, no window.
- C backend fixes made for this: 0xCC registers and 0xE000 locked cache now go through `ppc_slow_r/w` (they used to hit
  RAM), `mtdec` counts in `c->decw`, `icbi` calls the runtime, and `bctr` switches jump to local labels (case labels =
  data words that point into a function; pass `labels` to `emitC`).
- `test/rvz-test.mjs`: RVZ readers (C + JS) and .rvz → C → boot. Cross-checked both ways with `nodtool` 2.0.0-alpha.9.
- Tests (`npm run test:native`): `test/native-hw.mjs` = random device traffic, C vs JS, with ASan/UBSan;
  `test/native-test.mjs` = boot from .iso/.ciso, interrupts, real-mode call, thread switches, preemption with both threads at the
  same address, switch table, a linked REL. The fuzzers also run every program through `interp.c`.
- Build: `node tools/native-gen.mjs game.rvz gen --config <tww>/config/GZLE01` (needs Node 22.15+ for .rvz) does main.dol and
  all RELs straight from the disc (`tools/gcdisc.mjs`: RVZ, FST, Yaz0, RARC; no dtk needed),
  then `node tools/native-build.mjs gen build --cc "zig cc -target x86_64-windows-gnu"` (parallel, only what changed; CMake also
  works: `cmake -S native -B build -G Ninja -DGEN=gen`). GCC/Clang only, no MSVC.
- Windows: the native tests pass as .exe files under Wine:
  `CC="python3 -m ziglang cc -target x86_64-windows-gnu" RUN=<wine> node test/native-test.mjs` (in Claude's workspace start
  wine with `env -i`; its MALLOC_* variables crash it).

### Runs on the user's PC (hands-free, reports to D1)
`tools/pc-run.ps1`: one line in Takumi, `irm https://raw.githubusercontent.com/coye2/ube/recomp/recomp/tools/pc-run.ps1 | iex`.
Downloads pinned Node + zig + the tww function list into `%USERPROFILE%\Nagi` (`ww-port` until the next fresh start), takes the newest code from this branch, finds
the disc (any Wind Waker region: GZLE01, GZLP01, GZLJ01, D44J01), generates, builds, runs `game.exe --seconds 30`, and posts each stage to `/__recomp/report`:
read D1 `reports` where kind = `recomp-pc` (`$.stage` = tools/disc/generate/build/run/error/end, `$.text`). `-Watch` (opt-in, 4 h)
reruns on every new deployed build. Crashes and hangs are reported by the program itself (`native/main.c`).

### Next
0. State at build 2a4a6b0 (D1 report id 569), 30 s run on the user's PC (12 threads, GTX 1650, disc **GZLP01, Europe**, 50 Hz):
   15 threads, 6,197 switches, 0 lossy, 2,020 disc reads, 824 frames (25 fps from about 7 s on, the game's own PAL rate), 6.8 M draws,
   0 unknown GX bytes, 0 stray accesses, interpreted calls = interrupts, almost all polls idle (lots of CPU headroom).
   No input is modelled, so it should be sitting in the opening / title sequence; nothing has been drawn to check that yet.
   Found on the way: __builtin_setjmp is broken on Win64/clang (`jump.h`); PAL needs VI running at boot (`rt_boot`).
1. Watch loop: with `-Watch` on the PC, push here, wait about 2 min (runtime-only change) or 5 min (generated code changed),
   then read the newest `recomp-pc` rows with stage `run`.
2. Picture, through **Aurora** (github.com/encounter/aurora, MIT, tested at commit f77492f). Done and tested on Linux with a software GPU:
   - `native/gxa.c` translates the raw FIFO (hook `GX.on_cmd`) into Aurora's stream: CP/XF/BP pass through; array bases, textures, palettes
     and copy destinations become host pointers; indexed XF loads and display lists are expanded. Differences it covers: viewport origin
     340 vs 342, scissor offset sign, XF writes only in whole blocks, dual-texture switch (XF 0x1012), palettes snapshotted, array sizes from the indices used.
   - `native/view.cpp` + `view.h`: window / headless, frame pacing hooks, screenshots; plain C interface so it can be a DLL.
   - `native/view/fifoplay.c` draws captured frames offline; `test/gxa-scene.mjs` makes a synthetic scene + reference and compares.
     (Link recipe: build Aurora's `simple` example with DVD/CARD/THP off, then link gxa.o gx.o fifoplay.o view.o in place of simple.c.o.)
   - The frame captured by the phone (D1 gamefiles capture/*) is an all-black loading frame: no use as a picture test.
   - `native/prebuilt/windows-x64/view.dll` = view.cpp + Aurora for Windows (how: `native/prebuilt/README.md`). `main.c --window` loads it, feeds the
     controller (`view_pad`: keyboard + first gamepad), `--shot SEC FILE.bmp`. `test/gxa-boot.mjs` = guest program that streams the scene through
     the FIFO (whole program with `-DVIEW_STATIC`, headless, matches the reference). Under Wine, game.exe `--window` with
     `VIEW_BACKEND=vulkan VIEW_CPU=1` (allow the software GPU) draws the test scene with 0 pixels different from `--headless`. Without VIEW_CPU
     Aurora refuses llvmpipe and falls back to Wine's D3D12, which shows black: a fault of the test setup, not of the port. `VIEW_WAIT=1|0`
     makes draws wait for their shaders or not.
     First real run on the user's PC (GTX 1650, D3D12, GZLP01): title screen correct, 30 frames/s with every frame within ~35 ms, 0 unknown GX
     bytes. On Windows the process ends with TerminateProcess after the report: Dawn stops on an assertion while its device is torn down.
     `--autoplay SEC` taps Start, A, A, ... from SEC on; pc-run.ps1 uses it so its screenshots go past the title.
   - `pc-run.ps1` runs with a window for 60 s and posts JPEG screenshots: D1 `recomp-pc` rows with `$.stage` = `shot`, `$.image` = base64.
   To do: fix what looks wrong in the real game.
3. Audio out (controller port 1 is done, ported from hw.js), memory card (EXI EXT).
4. Speed: measure first (`tick_every`, guest registers in locals per block).

## Browser renderer
`src/gx-raster.js`: software GX renderer used offline against frames the phone captures (`/__recomp/file` names
`capture/fifo.bin`, `capture/gxstate.bin`, `capture/ram.gz`; GX register state lives in shared memory at `GXS_BASE`).
Capture is armed by bumping `CAPTURE_V` in index.html (frame N = N-th EFB→XFB copy).

## Nagi (PC): state on Dec 23
Runs on the user's PC (GTX 1650, GZLP01) from the title through the opening to Outset Island and the item/save menu.
- **Saves** `native/card.c`: slot A, 251 blocks, raw image `<work>/saves/card-a.raw` (Dolphin's format), created formatted; `.bak` = card at the
  last start. The status byte says "unlocked", so the SDK's DSP unlock never runs; SRAM needs the flash-ID checksum 0xff.
- **Sound** `native/zelda_ucode.c` (GPL port of Dolphin's Zelda.cpp, ucode 86840740), AI DMA in `hw.c`, output in `view.cpp`. The CPU may send a frame
  and its sync mails before it answers DCD10005: they are kept (`early`). Compared sample by sample with Dolphin's code on random voices.
- **UI** `native/ui/`: start screen, pause menu (Esc / Back), settings in `<work>/nagi.ini`, bindings, disc picker. `NAGI_PAGE=n` opens a page (tests).
- **Button pictures**: `tools/icons.mjs` lists the game's button textures by name; `view.cpp apply_icons` registers `native/icons/*.png`
  (drawn by `tools/make-icons.py`) in their place, following the last used device and the bindings; `fopMsgM_buttonW` (tint) is set to white meanwhile.
- **Cutscenes**: fast forward (`rt_speed`), one frame in four drawn, sound off, A tapped. Scene = `dEvt_control_c::mMode` 2 (gameInfo+0x529a) without d_a_title
  loaded, or `dScnOpen_Execute` running. Test flags: `--skip N` (cutscenes), `--fast N` (always), `--autoplay SEC`.
- **HD textures**: `tools/hd-pack.mjs` makes a pack once from the player's disc (Real-ESRGAN anime model on their GPU) in `<work>/textures-made`; the
  player's own Dolphin-format pack in `<work>/textures` goes over it. Never bundle or share either: Henriko Magnifico's pack asks not to be
  redistributed, and the made one contains the game's art. `test/hd-test.mjs`.
- **Widescreen** for any window shape: `fapGm_HIO_c::mAspectRatio` (0.96 x factor) drives camera and culling; `gxa.c flat_*` narrows orthographic draws unless
  they span the screen; on-screen display draws (`ppc_hud_draws`, called through `ppc_call`) go to the nearer edge; `mDoLib_project` is wrapped
  (renamed `<fn>_game` by native-gen) so flat markers over 3D things land right (`ppc_flat_callers`).
- Tests on the PC use their own card (`saves/test-card.raw`) and default settings.

## Phone (PWA) play mode — status Dec 23
- Default page = play: canvas + touch pad (stick, A B X Y, L Z R, START, C-stick toggle), keyboard, Bluetooth gamepads → SI port 1
  (`Hardware.pad()` reads shared memory `GXS_BASE + GXS_PAD`). `?probe` = the old timed test run. Page hidden → game stops.
- Frames: `src/gx.js` records every frame (EFB→XFB copy to the next) at `GXS_BASE+0x220000` and hands the finished one to
  `0x440000` whenever the renderer took the last (double buffer, no skipping). `gpu-worker.js` renders it.
- Renderer: `src/gx-gl.js` (WebGL2, 2× EFB). CPU does vertex decode/transform/lighting (allocation-free `loadFast`/`transformFast`),
  GPU does TEV (16 stages, konst, swaps, compare modes), fog, Z textures, alpha test, blending, culling, clipping. EFB copies stay
  on the GPU (`efbTexGL`, by RAM address; depth copies via `DEPTH_FS`; two-byte copies read back as IA8 via `uConv`).
  `src/gx-raster.js` = software reference (same parsing). Play mode reports fps/draws/cpuMs to D1 kind `recomp-play` every 30 s.
- Offline checking: phone uploads one busy frame (`capture/*` in D1 `gamefiles`, bump `CAPTURE_V`); render it in headless Chrome:
  `node test/gl-frame.mjs <dir with fifo.bin gxstate.bin ram.bin> out.png [scale] [stopAtCopy | -stopAtDraw]`.
- Numbers on iPhone 14: menus/story ~27 fps (game-limited), title scene ~11 fps before the last CPU speedup (≈56 ms → ≈half).
- Next: (1) move vertex transforms to the vertex shader (XF memory in a UBO, dirty ranges) for busy scenes; (2) audio = HLE of
  the JAudio/Zelda DSP ucode (mixing PBs from ARAM, AI DMA out through an AudioWorklet), see Dolphin `ZeldaHLE`; (3) memory card
  on EXI channel 0 (image in OPFS) so saving works and the "no Memory Card" notice goes away.

### Audio (Dec 23)
- `src/audio.js`: HLE of the JAudio/Zelda DSP ucode. DsetupTable (0x81) gives the 64-voice table (CH_BUF) and the AFC coefficient table; each DsyncFrame (0x82, 7 sub-frames × 80 samples) mixes every enabled voice (AFC 4-bit/2-bit ADPCM, PCM8, PCM16 from ARAM; pitch 0x1000 = 1.0; per-bus volume ramps; loop/end; sets the `done` flag) into the game's L/R frame buffers, then mails 0xF355FF00 once per sub-frame (the audio thread counts them).
- AI DMA (0x5030/0x5032/0x5036) is now modelled: each latched block plays for its length at 32 kHz, latching raises AIDINT, and the block's samples go to a ring in shared memory (GXS + 0x6e0000). The page plays that ring with an AudioWorklet (resampled, ~75 ms lead, drift-corrected). GXS_SIZE grew to 0x700000.
- Reverb sends (buses 0x0E80/0x0EE0/0x0CA0/0x0F40) feed a small Freeverb-style room (4 combs + 2 allpasses per channel, state in shared memory at GXS+0x6f3000). Not modelled: the game's own FX buffer settings, voice filters, oscillator sources. Play reports now include `audio {dspFrames, voices, buffered, underruns}`.
- Only DSP commands sent with a callback (0x81 DsetupTable, 0x8D) get a reply mail; DSPReleaseHalt2 (4 per sub-frame) is one-way. Replying to those cost ~800 extra CPU interrupts/thread switches a second and made the game crawl.
- Background music is disc audio streaming (JASHardStream -> DI 0xE1/0xE2/0xE4). hw.js models the drive stream (prepare, stop-at-end, cancel, status, looping) and decodes the 48 kHz DVD ADPCM into each AI DMA block at the AI stream volume.
- Test: `node test/audio-test.mjs`.
- Play mode is "lean" (rt.lean / hw.lean): the CPU state handed between thread workers on every OS thread switch no longer carries diagnostic logs (MMIO counts, DI log, console, hot-loop map, timeline). That JSON was ~30-60 KB per hand-off, hundreds of times a second.
- Black-screen detector on the page: after the game has drawn scenes, ~10 s of clear-only frames triggers a `recomp-diag` report (OS threads with wait queues and call chains, last disc command, audio mix peak/stream state).
- iPhone: Web Audio is muted by the silent switch unless the page asks for media playback; the page sets `navigator.audioSession.type = 'playback'` and loops a silent <audio> after the first tap.
- The music is "direct PCM" (DSP source type 33): JAIStreamMgr streams the BGM from disc (0x1680-byte reads), decodes it on the CPU into a PCM16 ring in main RAM (0x118 base, 0x114 = ring samples << 16), and reads the DSP's progress from 0x6c (samples left before the ring wraps, 16.16) and 0x74 (samples left in total). audio.js plays and reports these.
- "An error has occurred" was the SDK DVD library's 10 s timeout firing: our drive completed commands inside the register write, so TCINT could be taken before DVDLowRead armed its timeout alarm. In play mode the DI now completes 0.4 ms later (hw.diAt, finished in update()).

## Magma (second game: Nicktoons: Battle for Volcano Island, GU6E78), started 2026-12-23
- PC test: `pc-run.ps1 -Title Volcano -Watch` (folder `port-test`, reports run `test ...`, kind recomp-pc). No decomp symbols: `native-gen.mjs` guesses functions, finds `vmtext.bin`'s address (0x7F004000) and translates it.
- Runs at 59 fps: warning, autosave notice, copyright, memory card check, first level (Summoner's Rock). Videos (Bink) are decoded into display memory: `on_retrace` in `main.c` shows them.
- Sound: `ax_ucode.c`, Nintendo's standard program (AX, ucode crc d9d066ea), ported from Dolphin; the game uses FMOD on it. Test: `test/ax-test.mjs`.
- Wanted by the owner: everything Nagi has, HD textures with Real-ESRGAN, online co-op through Cloudflare (host streams, guest in a browser). They have one controller: player 2 = keyboard or a remote phone.
- `test/native-hw.mjs` differs from `src/hw.js` since c5d58f6 (phone sound changes); not a PC fault.

### Magma online (host streams, the friend plays in a browser on another PC)
- `native/online/online.cpp` -> `online.dll` (libdatachannel + Mbed TLS, libvpx VP8, Opus): the friend's offer arrives through the room, the answer goes back; picture (`online_frame`, fixed 1280x720, steps down when the PC is too slow), sound, and the friend's controller (`online_pad` -> controller 2). `view.cpp` loads it (`Net net`), captures the picture before our own menus are drawn over it.
- Picture (Dec 24): H.264 from the graphics card (`codec_win.h`: NVENC through D3D11, up to 1920x1080 at 60, 20 Mbit/s, `online_size` tells `view.cpp` what to capture), offered only when the card's encoder opened; else, and for browsers without H.264, VP8 at 1280x720 as before. The join app decodes with Windows' own decoder after trying a built-in test picture. `online_check` tries both on a PC (report stage `stream-check`). Tests: `ONLINE_H264FILE` = ready-made stream instead of a card, `ONLINE_VP8=1` = the old way.
- Capture: the graphics card turns the picture into NV12 of the stream's size (`g_colorYuv` in `aurora.patch`, `online_size` returns the kind, `online_frame_yuv`), so no colour work is left for the processor. Data rate: by packets asked for again and by the ping, not by REMB (which took a busy PC for a bad line: 0.6 to 19 Mbit/s, size flipping, on Dec 23). The page reports back (message 8): log lines `online: there ...`. `ms per picture` and `idle` lines show where a slow PC's time goes.
- The game's code is compiled -O2 for this PC's processor (`arch` in `native-build.mjs`); `c-fuzz` passes with -march=x86-64-v3.
- Sound: 320 kbit/s Opus, RED (each packet carries the two before it), sinc resampler, a limiter that looks 10 ms ahead. Before that the volume jumped down at every loud moment: a click each time (the static the owner heard). Test: `LOUD=1` for `test/online-host.c`, no click above 4 kHz.
- Freeze in the logo videos on a slow screen: `on_retrace` drew at every retrace and left the game no time; it now rests between pictures (`MAGMA_SLOW=33` to try). Games started by hand write `magma-log.txt`.
- Hero work (any hero in any level) is on branch `magma-heroes`; `recomp` is the stable version. Remove `tools/stable.txt` to get test runs again.
- Joining natively: `online_join` (same dll) receives (own reordering, repeat requests, bitrate reports), `view.cpp client_loop` shows it; from Magma's own menu or with the small `Magma Join.exe` (`native/join/join.c`, prebuilt in `native/prebuilt/magma-join/`), which has no game in it. The friend's PC installs it with `tools/magma-join.ps1`. Test: `test/online-join.c`; `ONLINE_DROP=3` on the host loses 3% of the packets.
- Names over the players: `tools/ttl-people.mjs` lists each hero's textures (`icons/people.txt`), `gxa.c people_draw` finds the heads while they are drawn and reads from the corner portraits (`UI_Faces`) which hero is whose; `view_tags` -> `online_tags` -> both screens. Names in the settings (`name`, `name2`) or from the friend.
- Button pictures: the game's font sheet (`SHEET` in `view.cpp`) holds them at `SHEET_AT`; `make_sheet` puts ours over them per controller kind (`icons/sheet-<style>.png`), `apply_icons` swaps them.
- The renderer (Aurora) is patched: `native/view/aurora.patch` (the graphics card shrinks the picture that is streamed).
- Icon: `native/magma.rc` -> `prebuilt/windows-x64/magma.res` (`zig rc`), linked by `native-build.mjs` for GU6 games.
- `deploy/room.js`: Durable Object `Room`, one per code, WebSocket text messages, only introduces the two. Optional relay: secrets TURN_ID and TURN_TOKEN (Cloudflare Realtime TURN); not set.
- `magma/index.html`: the friend's page, served at `/magma/?c=CODE`. `?auto=1&run=` = hands-free check, used by `pc-run.ps1` (Edge joins on the same PC; report stages `online-host`, `online`).
- Tests: `test/online-host.c` (picture + tone without the game), env `MAGMA_SERVER=127.0.0.1:8787` with `wrangler dev`, `MAGMA_HOST=1` starts hosting by itself.
- Library builds (versions): libdatachannel 0.24.5, Mbed TLS 3.6.8 (no threading, no TLS 1.3, DTLS-SRTP on), libvpx 1.16.0 (VP8 encoder only), Opus 1.6.1; licences in `native/third_party/online/LICENSES.txt`.

### Magma two players (done, seen on the PC in the first level)
- `hw.pad[4]` (port on/off, input, rumble); `view_pad2`: second gamepad, or the keyboard when `player2=1` (F2) and a gamepad is player 1. Player 2 joins with Start.
- The game keeps both players in one picture: there is no split-screen. `game.exe --two SEC` plays a stand-in player 2 from SEC on.

### Magma HD textures (done, checked on the PC in the first level: 59 fps, 868 pictures in 47 s on the GTX 1650)
- `toshi()` in `tools/hd-pack.mjs` reads the disc's `.ttl` files (layout in its comment; `TOSHI` = kind -> GX format and palette format; 0x30b/0x30c/0x30e are inferred from the numbering, not seen in the game yet).
- 0x310/0x30d have two IA8 palettes (alpha+red, green+blue) that the game joins: enlarged as one picture, saved as two.
- `game.exe --seen <file>` (`gxa_seen`) writes every texture the game draws with; the pack maker adds what the .ttl files lack at the next setup run.
- `pc-run.ps1`: `textures-made/running.txt` marks a run with HD textures; if it is still there next time, they are switched off (`off.txt`) and the Windows error log is sent.

### Magma widescreen (done, checked on the PC in the first level)
- `HOOKS` in `tools/native-gen.mjs` wraps the game's SetProjectionParams (7f17e114) with `toshi_projection` (`runtime.c`): the camera and what it leaves out as off screen are widened together (`cam_wide`).
- Menus: 3D that stays clear of the sides (`gxa_backdrop`) is zoomed evenly (`cam_zoom`) until it fills the width. Tilted full-width panels are narrowed, not taken for backdrops.
- `gxa_corners`: in levels, flat drawing in the corners goes to the sides; off while a wide panel (menu, message) is open.
- Videos with black bars are enlarged until they fill the window (`video_bar`, `ui_picture`). Screenshots of videos show the raw frame, not the zoom.
- Tilted panel seen correct on the PC. Not checked yet: pause menu, later levels.

**Name styles and Discord (Dec 23).** `OnlineStyle` = font, effect, two colours; `styled()` in `native/ui/ui.cpp` draws it, `dress()` in `magma/index.html` is the same look in CSS. Fonts: `native/ui/name_fonts.h` (Latin letters only, OFL) and base64 in the page. Data channel: 5 = the friend's style (8 bytes) and name, 6 = both names, styles and places from the host (3 is still accepted, 4 is gone). `native/discord.cpp` talks to Discord's local pipe; the application ID is `APP_ID` in `native/view.cpp` (the user's application "Magma", public; `discord_id=` in the settings replaces it). Tests: `test/fake-discord.c`, `VIEW_TITLE=Magma NAGI_PAGE=9` (names) or `10` (Discord). The log has a line "names at N s" with each player's hero and place for every test screenshot.

**Public repo (Dec 23): github.com/coye2/magma**, built from this folder like Nagi's: `native/`, the shared `src/`, eight `tools/`, own `setup.ps1`, README and `assets/`. No reports, no game files, art or screenshots of the game in it. Owner: no slogans or advertising tone in the texts. Repos and releases are created by the owner with kinako's `gh` command (this session may not); pushing works from here.

### Magma: four players and character select (started Dec 23, wanted by the owner)
How to look into the game's code: questions in `tools/probe.txt` (first line `only` = no test run), answered on the PC by `tools/probe.mjs`, reports with stage `probe`. Remove `only` (or the file) to get test runs again.
Found (GU6E78). The class names are in the code. Virtual tables are old GCC: {offset, function} every 8 bytes, `H::v288` = entry at 0x288.
- Player manager, global 0x8013558C (`r13-0x7af4`), ctor 7f10d2dc: +4 list of humans in play (array +0x14), +0x1c free humans, +0x24 heroes (array +0x34), +0x48/4c turn counters, +0x50 which human leads. The ctor makes exactly 2 humans (`li r30,2` at 7f10d340); lists are made for 4, and 7f10e480 copies FOUR heroes.
- Human (0x130 bytes, ctor 7f0fe0ac): +8/+c controller handle, +0x10 its hero, +0x14 last hero kind, +0x30 powers. 7f0fe1d8 reset, 7f0fe270(human, hero) take over, 7f0fed1c(human, handle) set controller, 7f0fe5f4 update.
- Hero (APlayerEntity): +0x1b0 its human (0 = computer), +0x120 busy/kind of control, v288 which hero it is, v290(human, 0) hand over.
- Manager: update 7f10e558 (Start on a free controller -> first free hero 7f10dd98 -> a free human), 7f10d4f4 add hero, 7f10dee0(old, new) replace a hero, 7f10de40(from, to) move a human to another hero, 7f10df60 drop out, 7f10d81c assign at level start.
- Input manager global 0x80135098: 7f00a198 number of controllers, 7f00a9fc(n) handle, 7f00a8f8(button, handle) pressed. Choose-players screen: AChoosePlayersState (table 8004ae78).
- Input manager, more: two slots {device, index} at +4 and +0xc, other fields follow at once, so slots 3 and 4 need a table elsewhere (guest memory from the game's allocator 7f176a30). Fixed at two: 7f00a198 (count, loops 2), 7f00a754 (fills the slots, index <= 1), 7f00a9fc (handle n = this+4+8n). 7f00a37c checks a handle. Plan: replace these natively (more `HOOKS` in native-gen, one per function), not patch the game's code.
- Heroes enter play through their own v30 (ADanny 7f110f..., calls 7f10d4f4): one hero object placed in the level = one hero in the team. `Character1..4` in the data belongs to APropWalkTo (where each of four walks to), not to spawn points. 7f117bfc swaps Sam for her Peeler suit with 7f10dee0: the example for swapping a hero during play. 7f0b070c lists the model files of each hero. `AInGameState::ctor` 7f03f10c calls 7f10d81c.
- 7f10e410 copies the heroes of exactly two humans: its callers (camera, displays) need a look for 3 and 4.
- Next: (1) who creates the level's hero objects and loads their files, (2) swap a hero through 7f10dee0 for character select, (3) third hero in level 1, (4) four humans, then camera, portraits, names, online.
