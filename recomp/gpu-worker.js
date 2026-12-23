// On-screen renderer (first version: software). The game threads publish one finished frame at a time into the
// live slot of the GX shared area (see src/gx.js); this worker replays it with GXRaster against the live guest RAM
// and draws the EFB->XFB copy onto the page's canvas. While it renders, the game skips recording frames.
import { GXRaster } from './src/gx-raster.js';
import { GXGL } from './src/gx-gl.js';
import { RAM_BASE, GXS_BASE } from './src/ppc.js';

self.onmessage = async ({ data }) => {
  const { memory, canvas, scale = 0.5, captureHeavy = 0 } = data;
  let wantCapture = captureHeavy;   // send one busy frame (and RAM) to private storage for offline debugging
  const buf = memory.buffer;
  // GPU renderer (WebGL2, `scale` x native resolution) when available, else the software renderer at half resolution
  const gl = canvas.getContext('webgl2', { antialias: false, depth: false, alpha: false, desynchronized: true, powerPreference: 'high-performance' });
  const ctx = gl ? null : canvas.getContext('2d');
  const mode = gl ? `GPU ${scale}x` : 'software 0.5x';
  const ram = new Uint8Array(buf, RAM_BASE, 0x1800000);
  const L = new Int32Array(buf, GXS_BASE + 0x220000, 4), R = new Int32Array(buf, GXS_BASE + 0x440000, 2);
  const u8 = new Uint8Array(buf);
  let seq = Atomics.load(L, 2), frames = 0, t0 = performance.now(), g = null, lastMs = 0;
  Atomics.store(L, 0, 0); Atomics.store(R, 0, 0); Atomics.store(L, 3, 1);                 // enable: the game starts recording frames
  // Wait without blocking the event loop: an OffscreenCanvas only shows what was drawn once the worker yields.
  const waitFrame = async () => { if (Atomics.waitAsync) { const r = Atomics.waitAsync(L, 2, seq, 1000); if (r.async) await r.value; } else await new Promise((r) => setTimeout(r, 16)); };
  for (;;) {
    await waitFrame();
    const now = Atomics.load(L, 2);
    if (now === seq || Atomics.load(R, 0) !== 1) continue;
    seq = now;
    const len = R[1];
    const state = u8.slice(GXS_BASE + 0x440010, GXS_BASE + 0x440010 + 0x4c00);
    const fifo = u8.slice(GXS_BASE + 0x445000, GXS_BASE + 0x445000 + len);
    Atomics.store(R, 0, 0);                                       // taken: the next finished frame can be handed over
    const tr = performance.now();
    try {
      g ??= gl ? new GXGL(ram, state, gl, { scale }) : new GXRaster(ram, state, { scale: 0.5 });
      g.reset(state);
      g.run(fifo);
      if (gl) g.flush();
      const f = gl ? null : g.frames[g.frames.length - 1];
      if (f) {
        if (canvas.width !== f.w || canvas.height !== f.h) { canvas.width = f.w; canvas.height = f.h; }
        ctx.putImageData(new ImageData(new Uint8ClampedArray(f.img.buffer, f.img.byteOffset, f.w * f.h * 4), f.w, f.h), 0, 0);
      }
      if (wantCapture && g.stats.draws >= wantCapture) { wantCapture = 0; self.postMessage({ capture: { state, fifo, ram: ram.slice() } }, [fifo.buffer]); }
      lastMs = performance.now() - tr;
      await new Promise((r) => setTimeout(r, 0));   // let the frame reach the screen
      frames++;
      const dt = performance.now() - t0;
      if (dt > 2000) { self.postMessage({ fps: +(frames * 1000 / dt).toFixed(1), draws: g.stats.draws, tris: g.stats.tris, mode, cpuMs: Math.round(lastMs) }); frames = 0; t0 = performance.now(); }
    } catch (e) { self.postMessage({ error: String(e.message ?? e) }); }
  }
};
