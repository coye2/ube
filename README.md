# Ube

**Ube** plays GameCube games you dumped from your own discs, as an app on your iPhone (a PWA: add it to your Home Screen from Safari).

- **Library:** add a game once and it stays on your phone. Ube copies it into its private storage in pieces, so even a 1.4 GB disc never has to fit in memory.
- **Formats:** .iso, .gcm, .ciso, .gcz, .rvz, .wia, .wbfs (and .dol/.elf), plus **.7z** archives, which Ube unpacks on the phone as they're added.
- **Portrait touch controls:** the game on top, one big gesture pad below. Drag for the stick, tap for A, touch and hold for A held, swipe for B, two-finger drag for the C-stick or D-pad, plus L, Z, R, X, Y, A, B and Start keys. Every gesture can be remapped, and each game can have its own layout.
- **Bluetooth controllers** work alongside touch.
- **Save states:** three slots per game with pictures, plus export and import.
- **Offline:** after one online launch, Ube opens and plays without a connection.

No games, BIOS files or links to them are included. Bring your own disc dumps.

## Running it

Ube is all static files in `public/`, served with cross-origin isolation headers (`public/_headers`), which the emulator needs for SharedArrayBuffer. It deploys to Cloudflare as a static-assets Worker:

```sh
npx -y wrangler@3 deploy
```

## How it's built

| Part | Where |
|---|---|
| Ube's app: library, game screen, controls, storage, offline | `public/ube/`, `public/index.html`, `public/play.html`, `public/sw.js` |
| Emulator engine: [Remenby31/wasm-dolphin](https://github.com/Remenby31/wasm-dolphin) (Dolphin compiled to WebAssembly, with ahead-of-time region compiling and a WebGPU renderer), unmodified | `public/src/`, `public/cores/`, `public/provenance/` (from commit aff2fd5), with Ube's changes below |
| 7z unpacker: [7-Zip](https://www.7-zip.org/) compiled to WebAssembly ([7z-wasm](https://www.npmjs.com/package/7z-wasm) 1.2.0) | `public/ube/7z/` |

## License and credits

Ube is free software under the **GNU General Public License v2 or later** (see `LICENSE`), the same license as the engine it's built on.

- **Dolphin** (GPLv2+) by the Dolphin Emulator Project: https://github.com/dolphin-emu/dolphin
- **wasm-dolphin** (GPLv2+): the WebAssembly port and JavaScript host Ube runs on, in the Remenby31 fork. Its source, build records and the Dolphin sources it vendors are at https://github.com/Remenby31/wasm-dolphin (originally https://github.com/dougchansan/wasm-dolphin), and `public/provenance/` pins exactly which ones built the included core.
- `public/ube/game-profiles.js` comes from the earlier dougchansan/wasm-dolphin host (GPLv2+).
- **7-Zip** by Igor Pavlov (GNU LGPL + unRAR restriction): see `public/ube/7z/License.txt` and `public/ube/7z/unRarLicense.txt`.

### Ube's changes to wasm-dolphin

Under GPLv2-or-later like the files they change, and marked `Ube change` in the code. The compiled core is byte-for-byte upstream.

- `public/src/ube-ciso.js` (new): a read-only ISO view of a CISO disc.
- `public/src/aot-cache.js` (`readDiscKeyFromFile`) and `public/src/aot-recomp.js` (`fileReader`): read the disc through that view, so ahead-of-time compiling works on `.ciso` files (the core already reads CISO natively).
- `public/src/upstream-discio-worker.js`: `loadBeforeBoot: true` for the region cache, so cached regions load before the boot instead of compiling on the disc worker during play.

### Cube engine and home screen

Ube's home screen and default player (`public/index.html`, `public/web/`, `public/audio/`) are [gamecube-webgpu](https://github.com/alishobeiri/gamecube-webgpu) by Ali Shobeiri (GPLv2+, commit 833644c0581b), a separate browser port of Dolphin with its own player page. Its 3D console model is GPLv3 (`public/web/models/gamecube/COPYING.txt`); three.js is MIT. Ube's changes, marked `Ube change`:

- `web/analytics.js`: analytics removed (and the vendored PostHog library deleted); nothing about play leaves the device.
- `web/intro.js`: the disc shelf lists the Ube library instead of bundled homebrew; `?g=<id>` opens an Ube game; CISO discs are handed over as ISO Blobs (`public/ube/ciso-blob.js`), since this engine cannot read CISO; “Bring your own game” adds to the Ube library (`public/ube/importer.js`); with Engine set to Ube, power opens Ube's own player (`play`).
- `web/covers.js`, `index.html`: bundled game covers and credits for the removed homebrew taken out; Ube's title, icons, manifest and service worker; a Library button; an Engine picker in the player's settings.
- `web/gpu.js`, `web/shaders.js`: on GPUs without dual-source blending (iPhone in Safari), draws that blend with destination alpha now output the real alpha, fixing the dark veil over 3D scenes.
- `audio/audio.js`, `web/main.js`: iOS playback audio session (sound is not muted by the silent switch), a silent unlock sample, and a `Sound (Ube)` line in the diagnostics.
- `web/themes.js`, `web/console3d.js`, `web/intro.js`, `index.html`: a Console theme picker with the retail GameCube colours, Japan exclusives included.

Ube's earlier library page (settings, saves, controls) is `public/library.html`.

Ube is not affiliated with Nintendo or the Dolphin project. GameCube is a trademark of Nintendo.
