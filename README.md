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
| Emulator engine: [wasm-dolphin](https://github.com/dougchansan/wasm-dolphin) (Dolphin compiled to WebAssembly), with Ube's changes listed below | `public/src/`, `public/cores/`, `public/provenance/` (from commit f12a2ac0056a) |
| 7z unpacker: [7-Zip](https://www.7-zip.org/) compiled to WebAssembly ([7z-wasm](https://www.npmjs.com/package/7z-wasm) 1.2.0) | `public/ube/7z/` |

## License and credits

Ube is free software under the **GNU General Public License v2 or later** (see `LICENSE`), the same license as the engine it's built on.

- **Dolphin** (GPLv2+) by the Dolphin Emulator Project: https://github.com/dolphin-emu/dolphin
- **wasm-dolphin** (GPLv2+): the WebAssembly port and JavaScript host Ube runs on. Its source, build records and the Dolphin sources it vendors are at https://github.com/dougchansan/wasm-dolphin, and `public/provenance/` pins exactly which ones built the included core.
- **7-Zip** by Igor Pavlov (GNU LGPL + unRAR restriction): see `public/ube/7z/License.txt` and `public/ube/7z/unRarLicense.txt`.

### Ube's changes to wasm-dolphin

All changes are under GPLv2-or-later, like the files they change, and are marked `Ube change` in the code. The compiled core (`dolphin-core-upstream.wasm`) is byte-for-byte upstream.

- `public/cores/dolphin/dolphin-core-upstream.js`: background JIT tier-up (`UbeAsyncJitLookup`). New blocks compile with `WebAssembly.compile` in the background and run interpreted until ready, instead of a synchronous compile that froze the core during bursts. Falls back to the upstream path on its own if it cannot help.
- `public/src/upstream-discio-worker.js`: relays the background compiler's reports to the status log.
- `public/build/core-candidates/4684fa49…/`: the untouched upstream core, used when Settings → Background compiling is off.

Ube is not affiliated with Nintendo or the Dolphin project. GameCube is a trademark of Nintendo.
