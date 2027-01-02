# Ube: engineering handoff

Running list of what was tried, the numbers, and what is next. Numbers come from the automatic reports
(D1 database `ube-reports`, table `reports`) unless marked "headless" (Chrome or WebKit on Linux with homebrew
test programs: only good for correctness, never for phone speed or memory).

Goal order: freezes, speed, stutter, memory/crashes, other browsers. Reference device: iPhone 14, Safari 26.6.

## Status (2027-01-02)

| Area | State | Evidence |
|---|---|---|
| SpongeBob freeze after the logos | Fixed (ube36) | iPhone report 09:17 UTC: 390 draws/frame, 3,840 frames |
| SpongeBob speed | 29-42% (ube36), 22-46% (ube37) | ube36: no block linking, 1.47M C++ dispatches/s, 732k interp calls/s. ube37 (linking on, no crash): dispatches 16k/s, interp 0.75-1.2M/s, all paired-single: psq_lu 129k, ps_cmpo1 129k, psq_lux/stux 8x81k, ps_cmpo0 47k |
| Mario Kart: Double Dash speed | about 45-50% (Dec 2026) | older reports, CPU bound |
| Wind Waker | not measured this round | |
| Pipeline stutter | pipeline memory shipped (ube37 page) | headless: 2nd boot made every pipeline ahead of time |
| Crash recovery | autosave + resume shipped | headless: autosave written, simulated kill, resume loaded |

## Done this round

1. **FIFO breakpoint freeze** (SpongeBob): the translator batches up to 256 bytes of gather-pipe writes before
   handing them to Dolphin. SpongeBob reads the FIFO write pointer (GXGetFifoPtrs) to place its frame-pacing
   breakpoint; the stale pointer put the breakpoint in front of the frame's own draw token (rp == bp, token reg
   20, waiting for 21). Fix: hand over batched writes before every hardware register access (`UbeGpSync` in
   src/WasmJit.cpp). Likely helps every game that paces frames with FIFO breakpoints.
2. **Pipeline memory**: gpu.js `pipelineDesc`/`warmPipelines`; main.js `pipeCache` keeps each game's pipeline
   states in IndexedDB `ube-pipes` and creates them with `createRenderPipelineAsync` at boot. Reports: `gpu.pipeMiss`,
   `gpu.pipeWarm`, `pipes`.
3. **Block linking on iPhone**: on by default again, with automatic fallback: an unclean exit of a session that had
   it on sets `localStorage['ube-ios-chain'] = 'crashed'` and sends a `chain-crash` report.
   Headless WebKit (Safari engine, desktop) ran a homebrew game with linking on, no crash.
4. **Advanced menu** (web/advanced.js): every switch in one place, global or per game; writes Dolphin INI lines and
   the core's jitoff bits.
5. **Autosave**: hidden slot `auto` on page hide and every 5 min; resume offer after an unclean exit. Reports: `auto`.
6. **Interpreter fallback report**: busiest instructions still going through Dolphin's interpreter, every 30 s
   (`interp:` log line).
7. Reports now carry `engine` (core build), `mem` (wasm heap, JS heap, device memory), `pipes`, `auto`.
8. **mfcr / mtcrf translated** (were interpreter fallbacks; common in compiled game code). Headless: Crafti and
   Methane run as before, both gone from the `interp:` list.
9. **Paired singles** (ube39): psq_l/st with a GQR format other than the one seen at translation now run a
   run-time-format path instead of the interpreter; psq_lx/stx/lux/stux and ps_cmpu0/o0/u1/o1 translated.
   Headless: four homebrew programs run as before.
10. `tools/install-core.sh`: one command to install a new core build.

## Measured: translator unit size (headless WebKit = Safari's engine, Crafti uncapped, two rounds each)

Blocks per translated function 4 / 16 / 32: 121+87 / 107+80 / 86+76 % speed. Bigger units are slower in JavaScriptCore,
so 4 stays the default. Auto-tune per game exists (?tune=on) but is off by default.

SpongeBob profile on iPhone (ube41): CPU thread 96-98% in translated code, graphics thread 99-100% idle, interpreter
calls ~20k/s. The limit is the speed of the generated code itself.

## Automatic CPU clock (ube-shell-v30)

A game that averages under 85% speed over 60 s of gameplay starts next time with the emulated CPU clocked lower
(-15 to -30 points, floor 50%); reports field `clock`. Advanced menu: on/off, explicit clock wins.

## Next

- Read SpongeBob's `interp:` lines and translate the busiest fallbacks in WasmJit.
- Check block linking on the iPhone (`jit` sample fields 3-4 are chain hits/attempts per second; `chain-crash` reports).
- Mario Kart and Wind Waker measurements on the new build; profile with the CPU phase sampler.
- Audio: look for ring underruns in the `sound` field during slow sections; target no crackles at full speed.
- Memory: find the real iOS ceiling (today phones get a fixed 384 MiB); watch `mem` and unclean exits.
- Android Chrome: WebGPU needs Android 12+; the one Android report (Android 10) fell back to the software picture.

## Test harness (headless, this workspace)

- Homebrew programs from gamecube-webgpu (`testrom/gxtest.dol`, `gxbench.dol`, `games/*/`) copied to `public/_t/`
  (not committed), served with COOP/COEP by a small node server; Playwright Chrome (`--enable-unsafe-webgpu
  --use-angle=swiftshader`) or WebKit (`?safe` for the software picture: no WebGPU in Linux WebKit).
- Use it for crashes, script errors and feature checks. Phone speed and memory only count from real reports.
