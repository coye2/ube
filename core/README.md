# Ube's emulator core (`public/web/next/`)

Built from [gamecube-webgpu](https://github.com/alishobeiri/gamecube-webgpu) at commit 833644c0581b (Dolphin at the
commit that repository pins, with its `patches/`), plus `ube-core.patch` here. Emscripten SDK 7.0.1.

    git clone https://github.com/alishobeiri/gamecube-webgpu && cd gamecube-webgpu && git checkout 833644c0581b
    git submodule update --init --recursive vendor/dolphin
    git apply ../ube-core.patch
    # install Emscripten 7.0.1 in vendor/emsdk, then:
    bash ./configure.sh && cmake --build build --target gcweb   # writes web/dolphin.js + web/dolphin.wasm

`public/web/next/dolphin.js` is that output with one Ube change: disc reads are counted and timed
(`globalThis.ubeDisc`, see the README at the top of the repository).

What `ube-core.patch` changes:

- Translator batching can be tuned from the page (`Shared::tune`, `?tune=hot,batch,slices,max`), and a cap on how
  many blocks are translated in one go spreads translation over several time slices.
- `tune[7]` holds "UBE1" so the page knows the tuning words exist.
- EFB peeks (a game reading back a pixel it drew) are served by the page (`OP_EFB_PEEK`, `Shared::peek_done/peek_val`)
  instead of always returning 0, and EFB access is switched on (gamecube-webgpu switched it off, like Dolphin's
  "Skip EFB Access from CPU"); games that wait on such reads around videos and loading screens no longer hang there.
- A `debug` command logs a snapshot (program counter, disc drive registers, interrupt state, scheduled events); the
  page asks for it when a running game shows no new pictures for 10 s, so freeze reports say what the game waits for.

- Batched graphics FIFO writes are handed over before every hardware register read or write, so a game that
  reads the FIFO write pointer (GXGetFifoPtrs) sees every command it wrote. SpongeBob set its frame-pacing FIFO
  breakpoint from a stale pointer and the GPU stopped in front of that frame's own draw token.

- Instructions that still run through Dolphin's interpreter are counted by opcode; every 30 s the busiest 12 are
  posted to the page (an `interp:` log line in the reports), so the translator can learn the ones that matter.

## Hot code memory (from the GC Recomp work)

GC Recomp (the `recomp` branch) translates a game's code ahead of time. Ube's translator now does the cheap half
of that: it remembers, per game, every block it translated (address plus a hash of the block's instructions).
The page keeps the list in IndexedDB (`ube-hot`) and writes it to `/user/ube-hot.bin` before the next boot of the
same game. A block on the list is queued for translation the first time it runs instead of after
`HOT_THRESHOLD` interpreted runs, so the game is at full speed from the start and most translation happens while
it loads. A block whose code changed has a different hash and is treated as new. `?jitoff=65536` turns it off in
the core; `?hot=0` skips the list and `?hot=reset` forgets every game's list.

