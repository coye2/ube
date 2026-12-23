/* Nintendo's standard sound program (AX): mixes the game's voices into 5 ms blocks at 32 kHz.
 * Ported from Dolphin's DSPHLE (AX.cpp, AXVoice.h, AXStructs.h, DSPAccelerator.cpp), Copyright 2008 Dolphin Emulator Project,
 * SPDX-License-Identifier: GPL-2.0-or-later. The four-point resampler needs coefficients from the console's ROM: linear is used instead. */
#include "runtime.h"
#include <stdlib.h>
typedef uint8_t u8; typedef uint16_t u16; typedef uint32_t u32; typedef int16_t s16; typedef int32_t s32; typedef int64_t s64;
enum { N = 160, MS = 32, ARAM = 0x1000000 };
enum { ML, MR, MSUR, AL, AR, AS, BL, BR, BS, BUFS };
static int buf[BUFS][N]; static u16 cmds[512]; static u16 comp_pos;
AxStats ax_stats;
/* a voice's parameter block, in 16-bit words */
enum { NEXT = 0, SRC_TYPE = 4, MIXER = 6, RUNNING = 7, STREAM = 8, VOL = 9, NUPD = 34, UPD = 39, DPOP = 41, ENV = 50, ENV_D = 51, LOOPING = 55, FORMAT = 56, LOOP = 57, END = 59, CUR = 61, COEF = 63, GAIN = 79, PRED = 80, YN1 = 81, YN2 = 82,
  RATIO = 83, FRAC = 85, LAST = 86, L_PRED = 90, L_YN1 = 91, L_YN2 = 92, LPF = 93, LPF_YN1 = 94, LPF_A0 = 95, LPF_B0 = 96, LOOPS = 97, PB_WORDS = 122 };

static u8 *ram(u32 a, u32 n) { static u8 none[8192]; a &= RAM_MASK; return a + n <= RAM_MASK + 1u ? ppc_mem + a : (memset(none, 0, sizeof none), none); }
static u16 r16(const u8 *p) { return (u16)(p[0] << 8 | p[1]); }
static s32 r32(const u8 *p) { return (s32)((u32)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3]); }
static void w32(u8 *p, s32 v) { p[0] = (u8)(v >> 24); p[1] = (u8)(v >> 16); p[2] = (u8)(v >> 8); p[3] = (u8)v; }
static u32 hilo(const u16 *w) { return (u32)w[0] << 16 | w[1]; }
static s16 clamp16(s64 v) { return (s16)(v < -0x8000 ? -0x8000 : v > 0x7fff ? 0x7fff : v); }
static void up(u32 a, const int *b) { u8 *p = ram(a, N * 4); for (int i = 0; i < N; i++) w32(p + 4 * i, b[i]); }
static void add(u32 a, int *b) { const u8 *p = ram(a, N * 4); for (int i = 0; i < N; i++) b[i] = (int)((u32)b[i] + (u32)r32(p + 4 * i)); }

/* ---- the sample reader ---- */
static struct { u32 start, end, cur; u16 fmt, pred; s16 yn1, yn2, gain; int stopped; u16 *pb; } acc;
static u8 aram(u32 a) { return a < ARAM ? hw.aram[a] : 0; }
static void at_end(void) {
  u16 *pb = acc.pb;
  if (!pb[LOOPING]) { pb[RUNNING] = 0; return; }
  acc.pred = pb[L_PRED] & 0x7f; acc.stopped = 0;
  if (pb[STREAM] != 1) { acc.yn1 = (s16)pb[L_YN1]; acc.yn2 = (s16)pb[L_YN2]; } else pb[LOOPS]++;
}
static s16 sample(void) {
  if (acc.stopped) return 0;
  const int size = acc.fmt & 3, decode = acc.fmt >> 2 & 3, scale = acc.fmt >> 4 & 3; s32 raw = 0; u32 step = 2; s16 v;
  if (decode == 0 || decode == 2) {
    if (size == 0) { raw = aram(acc.cur >> 1); raw = acc.cur & 1 ? raw & 15 : raw >> 4; } else if (size == 1) raw = aram(acc.cur); else if (size == 2) raw = (s16)(aram(acc.cur * 2) << 8 | aram(acc.cur * 2 + 1));
  }
  const s16 *c = (const s16 *)acc.pb + COEF; const int k = acc.pred >> 4 & 7; const s32 c1 = c[2 * k], c2 = c[2 * k + 1];
  if (decode == 0) {                                                       /* ADPCM: 14 samples of 4 bits after a byte with scale and predictor */
    raw &= 15; if (raw >= 8) raw -= 16;
    v = clamp16((s64)(1 << (acc.pred & 15)) * raw + ((0x400 + (s64)c1 * acc.yn1 + (s64)c2 * acc.yn2) >> 11));
    acc.yn2 = acc.yn1; acc.yn1 = v; acc.cur++;
    if ((acc.end & 15) == 0 && acc.cur == acc.end) acc.cur = acc.start + 1;
    else if ((acc.end & 15) == 1 && acc.cur == acc.end - 1) acc.cur = acc.start;
    else if ((acc.cur & 15) == 0) { acc.pred = aram((acc.cur & ~15u) >> 1) & 0x7f; acc.cur += 2; step += 2; }
  } else {
    const int sh = scale == 0 ? 11 : scale == 2 ? 16 : 0;
    v = (s16)((((s64)acc.gain * raw) >> sh) + (((s64)c1 * acc.yn1) >> sh) + (((s64)c2 * acc.yn2) >> sh)); acc.yn2 = acc.yn1; acc.yn1 = v; if (decode != 1) acc.cur++;
  }
  if (acc.cur == acc.end + step - 1) { acc.cur = acc.start; acc.stopped = 1; at_end(); }
  acc.cur &= 0xbfffffff; return v;
}
static void input(u16 *pb, s16 *out) {
  acc.pb = pb; acc.start = hilo(pb + LOOP) & 0x3fffffff; acc.end = hilo(pb + END) & 0x3fffffff; acc.cur = hilo(pb + CUR) & 0xbfffffff; acc.fmt = pb[FORMAT];
  acc.yn1 = (s16)pb[YN1]; acc.yn2 = (s16)pb[YN2]; acc.stopped = 0; acc.gain = (s16)pb[GAIN]; acc.pred = pb[PRED] & 0x7f;
  s16 *last = (s16 *)pb + LAST; u32 pos = pb[FRAC]; const u32 ratio = hilo(pb + RATIO);
  if (pb[SRC_TYPE] <= 1) {
    s16 t[4] = { last[0], last[1], last[2], last[3] }; u32 x = 0;         /* t[x & 3] is the oldest */
    for (int i = 0; i < MS; i++) {
      pos += ratio; while (pos >= 0x10000) { t[x++ & 3] = sample(); pos -= 0x10000; }
      const s32 f = (s32)pos; out[i] = f ? (s16)(((s64)t[x & 3] * (0x10000 - f) + (s64)t[(x + 1) & 3] * f) >> 16) : t[x & 3];
    }
    for (int k = 0; k < 4; k++) last[k] = t[(x + k) & 3];
  } else { for (int i = 0; i < MS; i++) out[i] = sample(); memcpy(last, out + MS - 4, 8); }
  pb[FRAC] = (u16)pos; pb[CUR] = (u16)(acc.cur >> 16); pb[CUR + 1] = (u16)acc.cur; pb[YN1] = (u16)acc.yn1; pb[YN2] = (u16)acc.yn2; pb[PRED] = acc.pred;
}

/* ---- voices ---- */
static void mix(int *out, const s16 *in, u16 *vol, u16 *dpop, int ramp) {
  const u16 d = ramp ? vol[1] : 0; for (int i = 0; i < MS; i++) { const s16 v = clamp16(((s64)in[i] * vol[0]) >> 15); out[i] += v; vol[0] = (u16)(vol[0] + d); *dpop = (u16)v; }
}
static void voice(u16 *pb, int at) {
  if (pb[RUNNING] != 1) return;
  s16 s[MS]; input(pb, s); ax_stats.voices++; ax_stats.formats |= 1u << (pb[FORMAT] & 31); ax_stats.sources |= 1u << (pb[SRC_TYPE] & 7);
  for (int i = 0; i < MS; i++) { s[i] = clamp16(((s32)s[i] * (s16)pb[ENV]) >> 15); pb[ENV] = (u16)(pb[ENV] + pb[ENV_D]); }
  if (pb[LPF]) for (int i = 0; i < MS; i++) pb[LPF_YN1] = (u16)(s[i] = clamp16(((s64)pb[LPF_A0] * s[i] + (s64)(s16)pb[LPF_B0] * (s16)pb[LPF_YN1]) >> 15));
  /* output, on bit, ramp bit, volume (word), last value (word) */
  static const struct { u8 b, v, d; u16 on, ramp; } to[] = { { ML, 0, 0, 1, 8 }, { MR, 2, 3, 2, 8 }, { MSUR, 14, 6, 4, 8 }, { AL, 4, 1, 0x10, 0x40 }, { AR, 6, 4, 0x20, 0x40 }, { AS, 16, 7, 0x80, 0x100 }, { BL, 8, 2, 0x200, 0x800 }, { BR, 10, 5, 0x400, 0x800 }, { BS, 12, 8, 0x1000, 0x2000 } };
  const u16 m = pb[MIXER]; for (int k = 0; k < BUFS; k++) if (m & to[k].on) mix(buf[to[k].b] + at, s, pb + VOL + to[k].v, pb + DPOP + to[k].d, m & to[k].ramp);
}
static void voices(u32 a) {
  for (int guard = 0; a && guard < 256; guard++) {
    u16 pb[PB_WORDS]; u8 *p = ram(a, sizeof pb); for (int k = 0; k < PB_WORDS; k++) pb[k] = r16(p + 2 * k);
    u16 upd[64]; { const u8 *q = ram(hilo(pb + UPD), 128); for (int k = 0; k < 64; k++) upd[k] = r16(q + 2 * k); }
    u16 count[5]; memcpy(count, pb + NUPD, sizeof count); u32 at = 0;
    for (int ms = 0; ms < 5; ms++) {                                       /* changes the game asked for at this millisecond */
      if (at < 32 && count[ms] <= 32 - at) for (u32 k = at; k < at + count[ms]; k++) if (upd[2 * k] < PB_WORDS) pb[upd[2 * k]] = upd[2 * k + 1];
      at += count[ms]; voice(pb, ms * MS);
    }
    for (int k = 0; k < PB_WORDS; k++) { p[2 * k] = (u8)(pb[k] >> 8); p[2 * k + 1] = (u8)pb[k]; }
    a = hilo(pb + NEXT);
  }
}

/* ---- the command list ---- */
static void setup(u32 a) {
  const u8 *p = ram(a, 54); for (int b = 0; b < BUFS; b++, p += 6) { const s32 v = r32(p), d = (s16)r16(p + 4); for (int i = 0; i < N; i++) buf[b][i] = v ? v + i * d : 0; }
}
static void compressor(u16 threshold, u16 release, u32 table) {
  int hit = 0; u32 off; for (int i = 0; i < N && !hit; i++) hit = abs(buf[ML][i]) > threshold || abs(buf[MR][i]) > threshold;
  if (hit) { off = comp_pos * N * 2u; comp_pos = release; } else if (comp_pos) { comp_pos--; off = (11u + comp_pos) * N * 2u; } else return;
  const u8 *p = ram(table + off, N * 2); for (int i = 0; i < N; i++) { const u16 c = r16(p + 2 * i); buf[ML][i] = (int)(((s64)buf[ML][i] * c) >> 15); buf[MR][i] = (int)(((s64)buf[MR][i] * c) >> 15); }
}
static void fetch(u32 a, u32 words) { memset(cmds, 0, sizeof cmds); if (words >= 512) words = 511; const u8 *p = ram(a, words * 2); for (u32 k = 0; k < words; k++) cmds[k] = r16(p + 2 * k); cmds[words] = 15; }
void ax_reset(void) { memset(buf, 0, sizeof buf); comp_pos = 0; }
void ax_list(uint32_t addr, uint32_t words) {
  u32 pb = 0; fetch(addr, words); ax_stats.lists++;
  for (int i = 0, guard = 0; i < 500 && guard < 4096; guard++) {
    const u16 cmd = cmds[i++]; const u16 *w = cmds + i;
    switch (cmd) {
      case 0x00: setup(hilo(w)); i += 2; break;
      case 0x01: { const u8 *p = ram(hilo(w), 3 * N * 4); for (int g = 0; g < 3; g++) for (int c = 0; c < 3; c++) for (int k = 0; k < N; k++) buf[3 * g + c][k] += (int)(((s64)r32(p + 4 * (c * N + k)) * w[2 + g]) >> 15); i += 5; break; }
      case 0x02: pb = hilo(w); i += 2; break;
      case 0x03: voices(pb); break;
      case 0x04: case 0x05: { const int b = cmd == 4 ? AL : BL; if (hilo(w)) for (int c = 0; c < 3; c++) up(hilo(w) + c * N * 4, buf[b + c]); for (int c = 0; c < 3; c++) add(hilo(w + 2) + c * N * 4, buf[c]); i += 4; break; }
      case 0x06: for (int c = 0; c < 3; c++) up(hilo(w) + c * N * 4, buf[c]); i += 2; break;
      case 0x07: { const u8 *p = ram(hilo(w), N * 4); for (int k = 0; k < N; k++) { buf[ML][k] = buf[MR][k] = r32(p + 4 * k); buf[MSUR][k] = 0; } i += 2; break; }
      case 0x08: i += 10; break;
      case 0x09: for (int c = 0; c < 3; c++) add(hilo(w) + c * N * 4, buf[c]); i += 2; break;
      case 0x0a: case 0x0b: case 0x0c: break;
      case 0x0d: { const u32 a = hilo(w), n = w[2]; fetch(a, n); i = 0; break; }
      case 0x0e: { up(hilo(w), buf[MSUR]); u8 *p = ram(hilo(w + 2), N * 4); for (int k = 0; k < N; k++) { const s16 r = clamp16(buf[MR][k]), l = clamp16(buf[ML][k]); p[4 * k] = (u8)(r >> 8); p[4 * k + 1] = (u8)r; p[4 * k + 2] = (u8)(l >> 8); p[4 * k + 3] = (u8)l; } i += 4; break; }
      case 0x0f: return;
      case 0x10: { const u32 u = hilo(w), d = hilo(w + 2); up(u, buf[BL]); up(u + N * 4, buf[BR]); const u8 *p = ram(d, N * 8); for (int k = 0; k < N; k++) { const s32 l = r32(p + 4 * k), r = r32(p + 4 * (N + k)); buf[BL][k] = l; buf[ML][k] += l; buf[BR][k] = r; buf[MR][k] -= r; } i += 4; break; }
      case 0x11: { const u8 *p = ram(hilo(w), N * 4); for (int k = 0; k < N; k++) { const s32 v = r32(p + 4 * k); buf[ML][k] = -v; buf[MR][k] = v; buf[MSUR][k] = 0; } i += 2; break; }
      case 0x12: compressor(w[0], w[1], hilo(w + 2)); i += 4; break;
      case 0x13: for (int c = 0; c < 3; c++) up(hilo(w) + c * N * 4, buf[AL + c]); up(hilo(w + 2), buf[BS]); add(hilo(w + 4), buf[ML]); add(hilo(w + 6), buf[MR]); add(hilo(w + 8), buf[BL]); add(hilo(w + 10), buf[BR]); i += 12; break;
      default: ax_stats.unknown++; ax_stats.last_unknown = cmd; return;
    }
  }
}
