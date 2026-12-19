# Ube

**Ube** plays GameCube games you dumped from your own discs, as an app on your iPhone (a PWA: add it to your Home Screen from Safari).

- **Console home screen:** a 3D GameCube with a disc shelf of your games, in eleven real console colours, Japan exclusives included.
- **Library:** add a game once and it stays on your phone. Ube copies it into its private storage in pieces, so even a 1.4 GB disc never has to fit in memory.
- **Formats:** .iso, .gcm, .ciso, .gcz, .rvz, .wia (and .dol/.elf), plus **.7z** archives, which Ube unpacks on the phone as they're added.
- **Touch controls** in portrait, and **Bluetooth controllers**.
- **Save states** and memory cards, kept on the phone.
- **Offline:** after one online launch, Ube opens and plays without a connection.

No games, BIOS files or links to them are included. Bring your own disc dumps.

## Running it

Ube is all static files in `public/`, served with cross-origin isolation headers (`public/_headers`), which the emulator needs for SharedArrayBuffer. It deploys to Cloudflare:

```sh
npx -y wrangler@3 deploy
```

### Automatic compatibility fallback

If a game shows a black screen for 45 seconds on the fast WebAssembly translator, Ube restarts it once by itself on
Dolphin's cached interpreter, which runs the game's code the way desktop Dolphin does (slower). The outcome is sent
with the automatic report, and a mode that works is remembered for that game on that device. `?compat=0` turns this
off and `?compat=reset` forgets what was learned.

## Ube Lab (hands-free testing)

Open Ube with `?lab`, tap Start once and leave the phone on. The page takes tests from a queue, boots each game with that test's settings without any input, measures it and moves on. `worker.js` serves the app and three endpoints (`/__ube/report`, `/__ube/next`, `/__ube/done`) backed by this account's D1 database `ube-reports` (tables `jobs` and `reports`). Running games also send a diagnostics report there every 30 s (`?noreport` turns that off). Nothing is sent anywhere else.

## How it's built

Ube is a fork of [gamecube-webgpu](https://github.com/alishobeiri/gamecube-webgpu) (commit 833644c0581b), a browser port of Dolphin with a WebGPU renderer.

| Part | Where |
|---|---|
| Page, player, renderer, emulator core (`web/dolphin.js`, `web/dolphin.wasm`) | `public/index.html`, `public/web/`, `public/audio/` |
| Ube's game storage and importer | `public/ube/` |
| Offline app shell | `public/sw.js` |
| Ube's rebuilt emulator core (the default; `?core=shipped` runs the original build); source changes in `core/` | `public/web/next/` |
| Ube Lab: test queue and reports (Worker + D1) | `worker.js`, `public/web/lab.js` |
| 7z unpacker: [7-Zip](https://www.7-zip.org/) compiled to WebAssembly ([7z-wasm](https://www.npmjs.com/package/7z-wasm) 1.2.0) | `public/ube/7z/` |

## License and credits

Ube is free software under the **GNU General Public License v2 or later** (see `LICENSE`), the same license as the code it's built on. Credits are kept here rather than in the app.

- **gamecube-webgpu** (GPLv2+) by Ali Shobeiri: https://github.com/alishobeiri/gamecube-webgpu. The emulator core in `public/web/dolphin.wasm` is built unmodified from that project's source at commit 833644c0581b.
- **Dolphin** (GPLv2+) by the Dolphin Emulator Project: https://github.com/dolphin-emu/dolphin
- Dolphin's per-game settings (`public/web/sys/GameSettings/`, from Dolphin's `Data/Sys/GameSettings`, GPLv2+).
- Dolphin's replacement GameCube fonts (`public/web/sys/GC/`, based on Droid Sans, Apache License 2.0): see `font-licenses.txt` there.
- The 3D console model (`public/web/models/gamecube/`) is GPLv3, by Hakimba/cartouche: see `COPYING.txt` there. **three.js** is MIT.
- `public/ube/game-profiles.js` comes from the dougchansan/wasm-dolphin host (GPLv2+).
- **7-Zip** by Igor Pavlov (GNU LGPL + unRAR restriction): see `public/ube/7z/License.txt` and `public/ube/7z/unRarLicense.txt`.

### Ube's changes to gamecube-webgpu

Under GPLv2-or-later, and marked `Ube change` in the code.

- `web/analytics.js`: analytics removed (and the vendored PostHog library deleted); nothing about play leaves the device.
- `web/intro.js`: the disc shelf lists the Ube library instead of bundled homebrew; `?g=<id>` opens an Ube game; "Bring your own game" adds to the library; CISO discs are handed over as ISO Blobs (`public/ube/ciso-blob.js`), since the core cannot read CISO.
- `web/covers.js`, `index.html`: bundled homebrew and its covers removed; Ube's name, icons, manifest and service worker; credits and project links moved out of the page into this file.
- `web/gpu.js`, `web/shaders.js`: on GPUs without dual-source blending (iPhone in Safari), draws that blend with destination alpha now output the real alpha, fixing the dark veil over 3D scenes.
- `audio/audio.js`, `web/main.js`: iOS playback audio session (sound is not muted by the silent switch), a silent unlock sample, and a `Sound (Ube)` line in the diagnostics.
- `web/dolphin.js` (generated by Emscripten), `web/host-worker.js`: disc reads are counted and timed, and the core's worker sends a heartbeat, for Ube Lab's freeze reports.
- `web/main.js`: Ube's rebuilt core by default, translating at most 8 blocks per time slice (fewer hitches at scene changes); a freeze watchdog that offers a one-tap restart; a profiler and translator counters for Ube Lab.
- `web/host-worker.js`: writes Dolphin's replacement GameCube fonts into Dolphin's Sys folder before a game boots (games that use the console's font need them).
- `web/host-worker.js`: before each boot, writes the game's entries from Dolphin's per-game settings (`web/sys/GameSettings/`) into Dolphin's Sys folder, so Dolphin's known fixes for that game apply (for example single-core mode for The SpongeBob SquarePants Movie).
- `web/themes.js`, `web/console3d.js`, `web/intro.js`, `index.html`: a Console theme picker with the retail GameCube colours.

Ube is not affiliated with Nintendo or the Dolphin project. GameCube is a trademark of Nintendo.
