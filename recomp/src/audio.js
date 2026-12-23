// High-level model of Wind Waker's JAudio ("Zelda") DSP ucode: mixes the 64 voice blocks
// (JASystem::DSPInterface::DSPBuffer, 0x180 bytes each, big-endian in guest RAM) from ARAM sample
// data into the left/right frame buffers named by DsyncFrame. The game then interleaves those into
// its DAC buffers and plays them through AI DMA, which hw.js copies into a shared ring for the page.
//
// Voice block fields used (offsets from the tww decomp, names from what the CPU side writes):
//   0x000 enabled            0x002 done (DSP -> CPU)       0x004 pitch (0x1000 = 1.0 at 32 kHz)
//   0x008 reset (playStart)  0x00c end requested           0x010 6 x {bus, target vol, current vol, delay}
//   0x068 start offset       0x100 source (block bytes: 9 AFC 4-bit, 5 AFC 2-bit, 8 PCM8, 16 PCM16)
//   0x102 loop flag  0x104/0x106 loop history  0x110 loop start  0x114 end  0x118 ARAM address
//
// Per-voice DSP-side state lives in shared memory (it must survive the CPU moving between thread
// workers): Int32 x 32 per voice at AUD_VOICES.

export const AUD_OFF = 0x6e0000;          // within the GX shared area: Int32 [ring write, ring read, active voices, DSP frames]
export const AUD_RING = 16384;            // stereo frames (Int16 L,R) at AUD_OFF + 0x40
export const AUD_VOICES = AUD_OFF + 0x40 + AUD_RING * 4;
export const AUD_END = AUD_VOICES + 64 * 128;

const VS = 32; // ints of state per voice
// state: 0 pos  1 frac(16.16)  2 h1  3 h2  4 decoded block (-1 none)  5 s0  6 s1  7 started  8..23 decoded samples
const AFC_COEF = [0, 0, 0x0800, 0, 0, 0x0800, 0x0400, 0x0400, 0x1000, -0x0800, 0x0e00, -0x0600, 0x0c00, -0x0400, 0x1200, -0x0a00,
  0x1068, -0x08c8, 0x12c0, -0x0b00, 0x1400, -0x0c00, 0x0800, -0x0800, 0x0400, -0x0400, -0x0400, 0x0400, -0x0400, 0, -0x0800, 0];

const BUS = new Map([[0x0d00, [1, 0]], [0x0d60, [0, 1]], [0x0dc0, [1, 0]], [0x0e20, [0, 1]], // dry front + back
  [0x0e80, [0.3, 0]], [0x0ee0, [0, 0.3]], [0x0ca0, [0.3, 0]], [0x0f40, [0, 0.3]]]);       // reverb sends, folded in lightly

export class AudioDSP {
  constructor(gxmem, aram) {
    this.g = gxmem; this.aram = aram;
    this.st = gxmem.byteLength >= AUD_END ? new Int32Array(gxmem.buffer, gxmem.byteOffset + AUD_VOICES, 64 * VS) : new Int32Array(64 * VS);
    this.ring = gxmem.byteLength >= AUD_END ? new Int16Array(gxmem.buffer, gxmem.byteOffset + AUD_OFF + 0x40, AUD_RING * 2) : null;
    this.hdr = gxmem.byteLength >= AUD_END ? new Int32Array(gxmem.buffer, gxmem.byteOffset + AUD_OFF, 4) : null;
    this.coef = Int16Array.from(AFC_COEF);
    this.L = new Float32Array(1024); this.R = new Float32Array(1024);
    this.voices = 0;
  }
  // DsetupTable(count, CH_BUF, DSPRES_FILTER, DSPADPCM_FILTER, FX_BUF)
  setup(ram, words) {
    this.count = words[0] & 0xffff; this.tbl = words[1] >>> 0;
    const c = ram.read(words[3] >>> 0, 64); if (c.length === 64) for (let i = 0; i < 32; i++) this.coef[i] = (c[2 * i] << 8 | c[2 * i + 1]) << 16 >> 16;
    this.st.fill(0);
  }
  // DsyncFrame: render `n` samples into the L/R buffers at guest addresses bl, br
  frame(ram, n, bl, br, level) {
    const L = this.L.fill(0, 0, n), R = this.R.fill(0, 0, n);
    if (this.tbl) {
      const cnt = Math.min(this.count || 64, 64), tb = ram.read(this.tbl, cnt * 0x180);
      const dv = new DataView(tb.buffer, tb.byteOffset, tb.byteLength);
      let active = 0;
      for (let v = 0; v < cnt; v++) {
        const o = v * 0x180;
        if (!dv.getUint16(o) || dv.getUint16(o + 2)) continue;
        active++;
        if (this.voice(dv, o, v, n, L, R)) ram.write(this.tbl + o, tb.subarray(o, o + 0x180));
      }
      this.voices = active;
      if (this.hdr) { this.hdr[2] = active; this.hdr[3] = (this.hdr[3] + 1) | 0; }
    }
    const g = (level || 0x1000) / 0x1000, out = new Uint8Array(n * 2), outR = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      let l = Math.round(L[i] * g), r = Math.round(R[i] * g);
      l = l > 32767 ? 32767 : l < -32768 ? -32768 : l; r = r > 32767 ? 32767 : r < -32768 ? -32768 : r;
      out[2 * i] = l >> 8; out[2 * i + 1] = l; outR[2 * i] = r >> 8; outR[2 * i + 1] = r;
    }
    if (bl) ram.write(bl, out);
    if (br) ram.write(br, outR);
  }
  // one voice for n output samples; returns true if its block changed
  voice(dv, o, v, n, L, R) {
    const S = this.st, b = v * VS;
    const src = dv.getUint16(o + 0x100), base = dv.getUint32(o + 0x118), loop = dv.getUint16(o + 0x102);
    const loopStart = dv.getUint32(o + 0x110), end = dv.getUint32(o + 0x114);
    const adpcm = src === 9 || src === 5;
    if (dv.getUint16(o + 8) || !S[b + 7]) {                     // playStart: restart the DSP-side state
      S[b] = adpcm ? 0 : dv.getInt32(o + 0x68); S[b + 1] = 0; S[b + 2] = 0; S[b + 3] = 0; S[b + 4] = -1; S[b + 7] = 1;
      S[b + 5] = 0; S[b + 6] = this.fetch(dv, o, b, src, base, loop, loopStart, end);
      dv.setUint16(o + 8, 0);
    }
    if (dv.getUint16(o + 0xc)) { dv.setUint16(o + 2, 1); S[b + 7] = 0; return true; } // end requested
    if (!(src === 9 || src === 5 || src === 8 || src === 16) || !base) { return false; } // oscillators etc.: silent
    // volumes: ramp current -> target over this frame, per bus
    const gl = [], gr = [], dl = [], dr = [];
    for (let m = 0; m < 6; m++) {
      const q = o + 0x10 + m * 8, bus = dv.getUint16(q), w = BUS.get(bus);
      if (!w) continue;
      const tgt = dv.getInt16(q + 2), cur = dv.getInt16(q + 4);
      const c0 = cur / 32768, c1 = tgt / 32768;
      gl.push(c0 * w[0]); gr.push(c0 * w[1]); dl.push((c1 - c0) * w[0] / n); dr.push((c1 - c0) * w[1] / n);
      dv.setInt16(q + 4, tgt);
    }
    let vl = 0, vr = 0, sl = 0, sr = 0;
    for (let k = 0; k < gl.length; k++) { vl += gl[k]; vr += gr[k]; sl += dl[k]; sr += dr[k]; }
    const step = Math.round(dv.getUint16(o + 4) * 16);             // 16.16
    let frac = S[b + 1], s0 = S[b + 5], s1 = S[b + 6];
    for (let i = 0; i < n; i++) {
      const s = s0 + ((s1 - s0) * frac) / 65536;
      L[i] += s * vl; R[i] += s * vr; vl += sl; vr += sr;
      frac += step;
      while (frac >= 65536) {
        frac -= 65536; s0 = s1; s1 = this.fetch(dv, o, b, src, base, loop, loopStart, end);
        if (!S[b + 7]) { dv.setUint16(o + 2, 1); S[b + 1] = 0; S[b + 5] = 0; S[b + 6] = 0; return true; } // reached the end
      }
    }
    S[b + 1] = frac; S[b + 5] = s0; S[b + 6] = s1;
    return true;
  }
  // next input sample (advances pos, handles loop/end)
  fetch(dv, o, b, src, base, loop, loopStart, end) {
    const S = this.st;
    let p = S[b];
    if (end && p >= end) {
      if (!loop) { S[b + 7] = 0; return 0; }
      p = loopStart;
      if (src === 9 || src === 5) { S[b + 2] = dv.getInt16(o + 0x104); S[b + 3] = dv.getInt16(o + 0x106); S[b + 4] = -2; }
    }
    S[b] = p + 1;
    const A = this.aram;
    if (src === 8) return ((A[(base + p) & 0xffffff] << 24) >> 16);
    if (src === 16) { const a = (base + 2 * p) & 0xffffff; return ((A[a] << 8 | A[a + 1]) << 16) >> 16; }
    const blk = p >> 4;
    if (S[b + 4] !== blk) {
      if (S[b + 4] === -2 && (p & 15)) {                           // loop into the middle of a block: decode it from loop history
        // the history saved for the loop applies at the loop sample; decode the whole block and accept the small error
      }
      this.decode(base, src, blk, b);
    }
    return S[b + 8 + (p & 15)];
  }
  decode(base, src, blk, b) {
    const S = this.st, A = this.aram, bytes = src, a = (base + blk * bytes) & 0xffffff;
    const hdr = A[a], scale = 1 << (hdr >> 4), ci = (hdr & 15) * 2, c0 = this.coef[ci], c1 = this.coef[ci + 1];
    let h1 = S[b + 2], h2 = S[b + 3];
    for (let i = 0; i < 16; i++) {
      let d;
      if (bytes === 9) { const by = A[(a + 1 + (i >> 1)) & 0xffffff]; d = (i & 1) ? (by << 28) >> 28 : (by << 24) >> 28; d = (d * scale) << 11; }
      else { const by = A[(a + 1 + (i >> 2)) & 0xffffff]; d = ((by << (24 + 2 * (i & 3))) >> 30); d = (d * scale) << 13; }
      let s = (d + c0 * h1 + c1 * h2) >> 11;
      s = s > 32767 ? 32767 : s < -32768 ? -32768 : s;
      S[b + 8 + i] = s; h2 = h1; h1 = s;
    }
    S[b + 2] = h1; S[b + 3] = h2; S[b + 4] = blk;
  }
  // AI DMA block (big-endian stereo, right sample first) -> shared ring (Int16 L,R)
  push(bytes) {
    const H = this.hdr, ring = this.ring; if (!H) return;
    const frames = bytes.length >> 2; let w = H[0];
    for (let i = 0; i < frames; i++) {
      const k = (w & (AUD_RING - 1)) * 2, q = i * 4;
      ring[k + 1] = (bytes[q] << 8 | bytes[q + 1]) << 16 >> 16;
      ring[k] = (bytes[q + 2] << 8 | bytes[q + 3]) << 16 >> 16;
      w = (w + 1) | 0;
    }
    Atomics.store(H, 0, w);
  }
}
