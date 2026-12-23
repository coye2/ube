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

export const AUD_OFF = 0x6e0000;          // within the GX shared area: Int32 [ring write, ring read, active voices, DSP frames, syncs, AI blocks, mails read, mail queue]
export const AUD_RING = 16384;            // stereo frames (Int16 L,R) at AUD_OFF + 0x40
export const AUD_VOICES = AUD_OFF + 0x40 + AUD_RING * 4;
export const AUD_END = AUD_VOICES + 64 * 128;

const VS = 32; // ints of state per voice
// state: 0 pos  1 frac(16.16)  2 h1  3 h2  4 decoded block (-1 none)  5 s0  6 s1  7 started  8..23 decoded samples
const AFC_COEF = [0, 0, 0x0800, 0, 0, 0x0800, 0x0400, 0x0400, 0x1000, -0x0800, 0x0e00, -0x0600, 0x0c00, -0x0400, 0x1200, -0x0a00,
  0x1068, -0x08c8, 0x12c0, -0x0b00, 0x1400, -0x0c00, 0x0800, -0x0800, 0x0400, -0x0400, -0x0400, 0x0400, -0x0400, 0, -0x0800, 0];

// bus -> [dry L, dry R, wet L, wet R]; the reverb buses feed a small Freeverb-style room (state in shared memory)
const BUS = new Map([[0x0d00, [1, 0, 0, 0]], [0x0d60, [0, 1, 0, 0]], [0x0dc0, [1, 0, 0, 0]], [0x0e20, [0, 1, 0, 0]],
  [0x0e80, [0, 0, 1, 0]], [0x0ee0, [0, 0, 0, 1]], [0x0ca0, [0, 0, 1, 0]], [0x0f40, [0, 0, 0, 1]]]);
export const AUD_REV = 0x6f3000;            // Int32 x 16 indices, then Float32 delay lines
const COMB = [810, 862, 927, 984], ALLP = [403, 248], SPREAD = 17;
const REV_LEN = 2 * (COMB.reduce((a, b) => a + b) + ALLP.reduce((a, b) => a + b) + 6 * SPREAD);

export class AudioDSP {
  constructor(gxmem, aram) {
    this.g = gxmem; this.aram = aram;
    this.st = gxmem.byteLength >= AUD_END ? new Int32Array(gxmem.buffer, gxmem.byteOffset + AUD_VOICES, 64 * VS) : new Int32Array(64 * VS);
    this.ring = gxmem.byteLength >= AUD_END ? new Int16Array(gxmem.buffer, gxmem.byteOffset + AUD_OFF + 0x40, AUD_RING * 2) : null;
    this.hdr = gxmem.byteLength >= AUD_END ? new Int32Array(gxmem.buffer, gxmem.byteOffset + AUD_OFF, 16) : null;
    this.coef = Int16Array.from(AFC_COEF);
    this.L = new Float32Array(1024); this.R = new Float32Array(1024); this.WL = new Float32Array(1024); this.WR = new Float32Array(1024);
    const big = gxmem.byteLength >= AUD_REV + 96 + REV_LEN * 4;
    this.ri = big ? new Int32Array(gxmem.buffer, gxmem.byteOffset + AUD_REV, 16) : new Int32Array(16);
    this.rl = big ? new Float32Array(gxmem.buffer, gxmem.byteOffset + AUD_REV + 64, REV_LEN) : new Float32Array(REV_LEN);
    this.damp = big ? new Float32Array(gxmem.buffer, gxmem.byteOffset + AUD_REV + 64 + REV_LEN * 4, 8) : new Float32Array(8);
    this.lines = []; let at = 0;
    for (let ch = 0; ch < 2; ch++) for (const n0 of [...COMB, ...ALLP]) { const n = n0 + ch * SPREAD; this.lines.push([at, n]); at += n; }
    this.voices = 0;
  }
  // DsetupTable(count, CH_BUF, DSPRES_FILTER, DSPADPCM_FILTER, FX_BUF)
  setup(ram, words) {
    this.count = words[0] & 0xffff; this.tbl = words[1] >>> 0; if (this.hdr) this.hdr[15] = this.tbl | 0;
    const c = ram.read(words[3] >>> 0, 64); if (c.length === 64) for (let i = 0; i < 32; i++) this.coef[i] = (c[2 * i] << 8 | c[2 * i + 1]) << 16 >> 16;
    this.st.fill(0); this.ri.fill(0); this.rl.fill(0); this.damp.fill(0);
  }
  // DsyncFrame: render `n` samples into the L/R buffers at guest addresses bl, br
  frame(ram, n, bl, br, level) {
    this.ram = ram;
    const L = this.L.fill(0, 0, n), R = this.R.fill(0, 0, n); this.WL.fill(0, 0, n); this.WR.fill(0, 0, n);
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
    this.reverb(n);
    const g = (level || 0x1000) / 0x1000, out = new Uint8Array(n * 2), outR = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      let l = Math.round(L[i] * g), r = Math.round(R[i] * g);
      l = l > 32767 ? 32767 : l < -32768 ? -32768 : l; r = r > 32767 ? 32767 : r < -32768 ? -32768 : r;
      out[2 * i] = l >> 8; out[2 * i + 1] = l; outR[2 * i] = r >> 8; outR[2 * i + 1] = r;
    }
    if (this.hdr) { let pk = 0; for (let i = 0; i < n; i++) { const a = Math.abs(L[i]) + Math.abs(R[i]); if (a > pk) pk = a; } this.hdr[12] = Math.min(65535, Math.round(pk * g)); }
    if (bl) ram.write(bl, out);
    if (br) ram.write(br, outR);
  }
  // one voice for n output samples; returns true if its block changed
  voice(dv, o, v, n, L, R) {
    const S = this.st, b = v * VS;
    const src = dv.getUint16(o + 0x100), base = dv.getUint32(o + 0x118), loop = dv.getUint16(o + 0x102);
    const loopStart = dv.getUint32(o + 0x110), end = dv.getUint32(o + 0x114);
    const adpcm = src === 9 || src === 5;
    const direct = src === 33;                                  // "direct PCM": PCM16 ring in main RAM filled by JAIStreamMgr (the music)
    const ring = direct ? end >>> 16 : 0;
    if (dv.getUint16(o + 8) || !S[b + 7]) {                     // playStart: restart the DSP-side state
      S[b] = adpcm || direct ? 0 : dv.getInt32(o + 0x68); S[b + 1] = 0; S[b + 2] = 0; S[b + 3] = 0; S[b + 4] = -1; S[b + 7] = 1;
      S[b + 5] = 0; S[b + 6] = direct ? 0 : this.fetch(dv, o, b, src, base, loop, loopStart, end);
      if (direct) dv.setUint32(o + 0x6c, (ring << 16) >>> 0);
      dv.setUint16(o + 8, 0);
    }
    if (dv.getUint16(o + 0xc)) { dv.setUint16(o + 2, 1); S[b + 7] = 0; return true; } // end requested
    if (!(src === 9 || src === 5 || src === 8 || src === 16 || (direct && ring && this.ram)) || !base) { return false; } // oscillators etc.: silent
    let fetched0 = 0;
    if (direct) {                                               // copy the stretch of the ring this frame will read
      const need = Math.ceil((S[b + 1] + n * dv.getUint16(o + 4) * 16) / 65536) + 2, mb = (this.mb ??= new Int16Array(8192));
      const p0 = S[b] % ring, first = Math.min(need, ring - p0);
      const put = (bytes, at) => { for (let i = 0; i < bytes.length >> 1; i++) mb[at + i] = (bytes[2 * i] << 8 | bytes[2 * i + 1]) << 16 >> 16; };
      put(this.ram.read(base + 2 * p0, 2 * first), 0);
      if (need > first) put(this.ram.read(base, 2 * (need - first)), first);
      this.mbBase = S[b]; fetched0 = S[b];
    }
    // volumes: ramp current -> target over this frame, per bus
    const gl = [], gr = [], dl = [], dr = [], wl = [], wr = [], el = [], er = [];
    for (let m = 0; m < 6; m++) {
      const q = o + 0x10 + m * 8, bus = dv.getUint16(q), w = BUS.get(bus);
      if (!w) continue;
      const tgt = dv.getInt16(q + 2), cur = dv.getInt16(q + 4);
      const c0 = cur / 32768, c1 = tgt / 32768;
      gl.push(c0 * w[0]); gr.push(c0 * w[1]); dl.push((c1 - c0) * w[0] / n); dr.push((c1 - c0) * w[1] / n);
      wl.push(c0 * w[2]); wr.push(c0 * w[3]); el.push((c1 - c0) * w[2] / n); er.push((c1 - c0) * w[3] / n);
      dv.setInt16(q + 4, tgt);
    }
    if (dv.getUint16(o + 0x58)) {                               // "auto mixer" (setAutoMixer): one volume + pan + effect send, used by sound effects
      const cur = dv.getUint16(o + 0x54) / 32768, tgt = dv.getUint16(o + 0x56) / 32768, pm = dv.getUint16(o + 0x50), fx = (dv.getUint16(o + 0x52) >>> 8) / 127;
      const pan = Math.min(127, (pm >>> 8) & 0x7f) / 127, pl = Math.cos(pan * Math.PI / 2), pr = Math.sin(pan * Math.PI / 2);
      gl.push(cur * pl); gr.push(cur * pr); dl.push((tgt - cur) * pl / n); dr.push((tgt - cur) * pr / n);
      wl.push(cur * fx * pl); wr.push(cur * fx * pr); el.push((tgt - cur) * fx * pl / n); er.push((tgt - cur) * fx * pr / n);
      dv.setUint16(o + 0x54, dv.getUint16(o + 0x56));
    }
    let vl = 0, vr = 0, sl = 0, sr = 0, ul = 0, ur = 0, tl = 0, tr = 0;
    for (let k = 0; k < gl.length; k++) { vl += gl[k]; vr += gr[k]; sl += dl[k]; sr += dr[k]; ul += wl[k]; ur += wr[k]; tl += el[k]; tr += er[k]; }
    const WL = this.WL, WR = this.WR, wet = ul !== 0 || ur !== 0 || tl !== 0 || tr !== 0;
    const step = Math.round(dv.getUint16(o + 4) * 16);             // 16.16
    let frac = S[b + 1], s0 = S[b + 5], s1 = S[b + 6];
    for (let i = 0; i < n; i++) {
      const s = s0 + ((s1 - s0) * frac) / 65536;
      L[i] += s * vl; R[i] += s * vr; vl += sl; vr += sr;
      if (wet) { WL[i] += s * ul; WR[i] += s * ur; ul += tl; ur += tr; }
      frac += step;
      while (frac >= 65536) {
        frac -= 65536; s0 = s1; s1 = this.fetch(dv, o, b, src, base, loop, loopStart, end);
        if (!S[b + 7]) { dv.setUint16(o + 2, 1); S[b + 1] = 0; S[b + 5] = 0; S[b + 6] = 0; return true; } // reached the end
      }
    }
    S[b + 1] = frac; S[b + 5] = s0; S[b + 6] = s1;
    if (direct) {                                               // report progress the way JAIStreamMgr reads it
      const used = S[b] - fetched0; S[b] %= ring;
      dv.setUint32(o + 0x6c, (((ring - S[b]) << 16) - frac) >>> 0);   // samples left before the ring wraps (16.16)
      const rem = dv.getUint32(o + 0x74);
      if (rem !== 0xffffffff) { const r2 = Math.max(0, rem - used); dv.setUint32(o + 0x74, r2); if (!r2) { dv.setUint16(o + 2, 1); S[b + 7] = 0; } }
    }
    return true;
  }
  // Freeverb-style room on the reverb sends: 4 damped combs + 2 allpasses per channel, added to the dry mix
  reverb(n) {
    const I = this.ri, D = this.rl, Ls = this.lines, out = [this.L, this.R], inp = [this.WL, this.WR];
    for (let ch = 0; ch < 2; ch++) {
      const x = inp[ch], y = out[ch];
      let any = false; for (let i = 0; i < n; i++) if (x[i] !== 0) { any = true; break; }
      if (!any && !I[14 + ch]) continue;                    // silent and tail already decayed
      let energy = 0;
      for (let i = 0; i < n; i++) {
        const xi = x[i] * 0.12; let acc = 0;
        for (let c = 0; c < 4; c++) {
          const li = ch * 6 + c, [at, len] = Ls[li], p = I[li], v = D[at + p];
          I[li] = p + 1 >= len ? 0 : p + 1;
          const fs = this.damp;
          fs[ch * 4 + c] = v * 0.75 + fs[ch * 4 + c] * 0.25;
          D[at + p] = xi + fs[ch * 4 + c] * 0.8;
          acc += v;
        }
        for (let a = 0; a < 2; a++) {
          const li = ch * 6 + 4 + a, [at, len] = Ls[li], p = I[li], b = D[at + p];
          I[li] = p + 1 >= len ? 0 : p + 1;
          D[at + p] = acc + b * 0.5; acc = b - acc;
        }
        y[i] += acc * 0.9; energy += acc * acc;
      }
      I[14 + ch] = any ? 4 : energy > 1 ? Math.max(I[14 + ch], 1) : Math.max(0, I[14 + ch] - 1); // keep running while the tail lasts
    }
  }
  // next input sample (advances pos, handles loop/end)
  fetch(dv, o, b, src, base, loop, loopStart, end) {
    const S = this.st;
    let p = S[b];
    if (src !== 33 && end && p >= end) {
      if (!loop) { S[b + 7] = 0; return 0; }
      p = loopStart;
      if (src === 9 || src === 5) { S[b + 2] = dv.getInt16(o + 0x104); S[b + 3] = dv.getInt16(o + 0x106); S[b + 4] = -2; }
    }
    S[b] = p + 1;
    if (src === 33) return this.mb[p - this.mbBase] ?? 0;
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
