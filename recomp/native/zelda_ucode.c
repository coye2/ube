// SPDX-License-Identifier: GPL-2.0-or-later
/* The sound program Wind Waker runs on the DSP (JAudio's mixer, "Zelda ucode" 86840740): mail protocol and mixing.
 * Ported to C from Dolphin's Source/Core/Core/HW/DSPHLE/UCodes/Zelda.cpp, Copyright 2009 Dolphin Emulator Project, GPL-2.0-or-later;
 * only the parts this ucode uses. Changed for Nagi, December 2026. */
#include "runtime.h"
#include <string.h>
typedef int16_t s16; typedef uint16_t u16; typedef int32_t s32; typedef uint32_t u32; typedef int64_t s64;
#define N 0x50
typedef s16 Buf[N];
/* voice parameter block, in 16-bit words */
enum { ENABLED = 0, DONE = 1, RATIO = 2, RESET = 4, END_REACHED = 5, USE_CONST = 6, CHAN = 8, DOLBY_POS = 0x28, DOLBY_REVERB, DOLBY_CUR, DOLBY_TARGET, USE_DOLBY, POS_FRAC = 0x30,
  AFC_LEFT = 0x32, CONST_SAMPLE, CUR_POS = 0x34, BEFORE_LOOP = 0x36, ARAM_ADDR = 0x38, REMAINING = 0x3a, RESAMPLE = 0x3c, BIQUAD = 0x54, AFC_SAMPLES = 0x58, LP_Y = 0x68, LP_X,
  SOURCE = 0x80, LOOPING, LOOP_Y1, LOOP_Y2, FILTERS, END_REQUESTED, LOOP_ADDR = 0x88, LOOP_START = 0x8a, BASE = 0x8c, BIQUAD_C = 0xa4, LP_COEFF = 0xa8 };
static struct {
  int state, can_exec, max_voice, prepared; u32 expect, q[64], rd, wr, pending; u16 skip[256];
  u32 early[32], n_early;                                                  /* sync mails for a frame command that still waits for "continue" */
  u32 frames, voices, frame, voice, vpb, rpb, out_l, out_r; u16 volume;
  Buf front_l, front_r, back_l, back_r, front_lr, front_rr, back_lr, back_rr, unk0r, unk1r, unk0, unk1, unk2;
  s16 last8[4][8], resample[0x100], pattern[0x100], sine[0x80], afc[0x20]; u16 rpb_frame[4];
} z;
ZeldaStats zelda_stats;
enum { WAITING, RENDERING, WRITING, HALTED, EARLY };
static s16 clamp(s64 v) { return (s16)(v < -0x8000 ? -0x8000 : v > 0x7fff ? 0x7fff : v); }
static uint8_t *ram(u32 a) { return ppc_mem + (a & RAM_MASK); }
static void get(void *dst, u32 a, u32 bytes) { u16 *d = dst; a &= RAM_MASK; if (bytes > RAM_MASK + 1u - a) { memset(dst, 0, bytes); return; } const uint8_t *p = ram(a); for (u32 i = 0; i < bytes / 2; i++) d[i] = (u16)(p[2 * i] << 8 | p[2 * i + 1]); }
static void put(u32 a, const void *src, u32 bytes) { const u16 *s = src; a &= RAM_MASK; if (bytes > RAM_MASK + 1u - a) return; uint8_t *p = ram(a); for (u32 i = 0; i < bytes / 2; i++) { p[2 * i] = (uint8_t)(s[i] >> 8); p[2 * i + 1] = (uint8_t)s[i]; } }
static u32 g32(const u16 *v, int f) { return (u32)v[f] << 16 | v[f + 1]; }
static void s32_(u16 *v, int f, u32 x) { v[f] = (u16)(x >> 16); v[f + 1] = (u16)x; }

static void volume(Buf b, u16 vol, int bits) { for (int i = 0; i < N; i++) b[i] = clamp((s32)((u32)(s32)b[i] * vol) >> (16 - bits)); }
static void add(s16 *d, const s16 *s, int n, u16 vol) { while (n--) { *d = (s16)(*d + clamp((s32)((u32)(s32)*s++ * vol) >> 15)); d++; } }
static s32 add_ramp(Buf d, const Buf s, s32 vol, s32 step) { if (!vol && !step) return vol; for (int i = 0; i < N; i++) { d[i] = (s16)(d[i] + (((vol >> 16) * s[i]) >> 16)); vol = (s32)((u32)vol + (u32)step); } return vol; }
static s16 *buffer(u16 id) {
  switch (id) {
    case 0x0d00: return z.front_l; case 0x0d60: return z.front_r; case 0x0f40: return z.back_l; case 0x0ca0: return z.back_r;
    case 0x0e80: return z.front_lr; case 0x0ee0: return z.front_rr; case 0x0c00: return z.back_lr; case 0x0c50: return z.back_rr;
    case 0x0dc0: return z.unk0r; case 0x0e20: return z.unk1r; case 0x09a0: return z.unk0; case 0x0fa0: return z.unk1; case 0x0b00: return z.unk2;
    default: return NULL;
  }
}
static void fir8(s16 *b, const s16 *c) { for (int i = 0; i < N; i++) { s64 s = 0; for (int j = 0; j < 8; j++) s += (s32)b[i + j] * c[j]; b[i] = clamp(s >> 15); } }
static void reverb(int after) {
  if (!z.rpb) return;
  s16 *bufs[4] = { z.unk0r, z.unk1r, z.front_lr, z.front_rr };
  for (int k = 0; k < 4; k++) {
    u16 r[16]; get(r, z.rpb + k * 32, 32);                       /* enabled, frames, address, 2 x (buffer, volume), 8 filter coefficients */
    if (!r[0] || !r[1]) continue;
    const u32 at = g32(r, 2) + z.rpb_frame[k] * N * 2u;
    if (after) { put(at, bufs[k], N * 2); z.rpb_frame[k] = (u16)((z.rpb_frame[k] + 1) % r[1]); continue; }
    s16 b[N + 8]; memcpy(b, z.last8[k], 16); get(b + 8, at, N * 2); memcpy(z.last8[k], b + N, 16);
    if (r[0] & 1) fir8(b, (s16 *)r + 8);
    for (int d = 0; d < 2; d++) { s16 *to = r[4 + 2 * d] ? buffer(r[4 + 2 * d]) : NULL; if (to) add(to, b, N, r[5 + 2 * d]); }
    if (r[0] & 2) fir8(b, (s16 *)r + 8);
    memcpy(bufs[k], b, N * 2);
  }
}
static void prepare(void) {
  if (z.prepared) return;
  memset(z.front_l, 0, sizeof(Buf)); memset(z.front_r, 0, sizeof(Buf));
  volume(z.back_l, 0x6784, 1); volume(z.back_r, 0x6784, 1);
  reverb(0);
  add(z.front_lr, z.back_lr, 0x50, 0x7fff); add(z.front_rr, z.back_lr, 0x50, 0xb820); add(z.front_lr, z.back_rr + 0x28, 0x28, 0xb820); add(z.front_rr, z.back_rr + 0x28, 0x28, 0x7fff);
  memset(z.back_lr, 0, sizeof(Buf)); memset(z.back_rr, 0, sizeof(Buf));
  s16 *p = z.pattern + 0x80; s32 y2 = p[0x3e], y1 = p[0x3f];     /* the two noise patterns change every frame */
  for (int i = 0; i < 0x40; i += 2) {
    u32 v = (u32)(y2 * y1) - ((u32)p[i] << 16); y2 = y1; y1 = p[i]; p[i] = (s16)(v >> 16);
    v = 2 * ((u32)(y2 * y1) + ((u32)p[i + 1] << 16)); y2 = y1; y1 = p[i + 1]; p[i + 1] = (s16)(v >> 16);
  }
  p = z.pattern + 0xc0; y2 = p[0x3e]; y1 = p[0x3f]; const s16 acc = (s16)y1; s16 step = (s16)(p[0] + ((s32)((u32)(y1 * y2) + ((u32)y2 << 16) + (u32)y1) >> 16)); step = (s16)((step & 0x1ff) | 0x2000);
  for (int i = 0; i < 0x40; i++) p[i] = (s16)(acc + (i + 1) * step);
  z.prepared = 1;
}
static const uint8_t *aram(u32 a, u32 n) { return hw.aram && a < 0x1000000 && n <= 0x1000000 - a ? hw.aram + a : NULL; }
static void afc_decode(u16 *v, s16 *dst, u32 blocks) {
  const u32 size = v[SOURCE], a = g32(v, ARAM_ADDR); const uint8_t *s = aram(a, blocks * size); s32_(v, ARAM_ADDR, a + blocks * size);
  if (!s) { memset(dst, 0, blocks * 32); return; }
  s16 *h = (s16 *)v + AFC_SAMPLES; s32 y1 = h[15], y2 = h[14];
  while (blocks--) {
    const s32 delta = (s16)(1 << (*s >> 4)), c1 = z.afc[(*s & 15) * 2], c2 = z.afc[(*s & 15) * 2 + 1]; s++;
    for (int i = 0; i < 16; i++) {
      const s32 n = size == 9 ? (s16)(((i & 1 ? s[i >> 1] : s[i >> 1] >> 4) & 15) << 12) >> 1 : (s16)(((s[i >> 2] >> (6 - 2 * (i & 3))) & 3) << 14) >> 1;
      const s16 y = clamp(((s64)delta * n + (s64)y1 * c1 + (s64)y2 * c2) >> 11); *dst++ = y; y2 = y1; y1 = y;
    }
    s += size - 1;
  }
  h[14] = (s16)y2; h[15] = (s16)y1;
}
/* dst has room for want + 15 samples (whole blocks are decoded into it) */
static void afc_samples(s16 *dst, u16 *v, u32 want) {
  s16 *left = (s16 *)v + AFC_SAMPLES;
  if (v[RESET]) { left[14] = left[15] = 0; v[AFC_LEFT] = 0; s32_(v, REMAINING, g32(v, LOOP_START)); s32_(v, ARAM_ADDR, g32(v, BASE)); }
  if (v[DONE]) { memset(dst, 0, want * 2); return; }
  if (v[AFC_LEFT] > 16) v[AFC_LEFT] = 16;
  for (int guard = 0; ; guard++) {
    const u32 n = v[AFC_LEFT] < want ? v[AFC_LEFT] : want; memcpy(dst, left + 16 - v[AFC_LEFT], n * 2); dst += n; v[AFC_LEFT] = (u16)(v[AFC_LEFT] - n); want -= n;
    if (!want) return;
    const u32 rem = g32(v, REMAINING);
    if (want <= rem) {
      const u32 blocks = (want + 15) >> 4, got = blocks << 4;
      if (got < rem) { v[AFC_LEFT] = (u16)(got - want); s32_(v, REMAINING, rem - got); } else { v[AFC_LEFT] = (u16)(rem - want); s32_(v, REMAINING, 0); }
      afc_decode(v, dst, blocks);
      if (v[AFC_LEFT]) {
        memcpy(left, dst + got - 16, 32);
        if (!g32(v, REMAINING) && g32(v, LOOP_START)) { const s16 *b = left + ((g32(v, LOOP_START) + 15) & 15); for (int i = 0; i < v[AFC_LEFT] && b >= left; i++) left[15 - i] = *b--; }
      }
      return;
    }
    if (rem) { want -= rem; afc_decode(v, dst, (rem + 15) >> 4); dst += rem; }
    if (!v[LOOPING] || guard > 0x500) { v[DONE] = 1; memset(dst, 0, want * 2); return; }
    const u32 loop = g32(v, LOOP_ADDR);
    s32_(v, ARAM_ADDR, g32(v, BASE) + (loop >> 4) * v[SOURCE]); left[14] = (s16)v[LOOP_Y2]; left[15] = (s16)v[LOOP_Y1]; afc_decode(v, left, 1);
    v[AFC_LEFT] = (u16)(16 - (loop & 15)); const s64 r = (s64)g32(v, LOOP_START) - v[AFC_LEFT] - loop; s32_(v, REMAINING, r > 0 ? (u32)r : 0);
  }
}
static void pcm_samples(s16 *dst, u16 *v, u32 want, u32 width) {
  if (v[DONE]) { memset(dst, 0, want * 2); return; }
  if (v[RESET]) { s32_(v, REMAINING, g32(v, LOOP_START) - g32(v, CUR_POS)); s32_(v, ARAM_ADDR, g32(v, BASE) + g32(v, CUR_POS) * width); }
  v[END_REACHED] = 0;
  for (int guard = 0; want; guard++) {
    if (v[END_REACHED]) {
      v[END_REACHED] = 0;
      if (!v[LOOPING] || guard > 0x500) { memset(dst, 0, want * 2); v[DONE] = 1; return; }
      s32_(v, CUR_POS, g32(v, LOOP_ADDR)); s32_(v, REMAINING, g32(v, LOOP_START) - g32(v, CUR_POS)); s32_(v, ARAM_ADDR, g32(v, BASE) + g32(v, CUR_POS) * width);
    }
    const u32 rem = g32(v, REMAINING), n = rem < want ? rem : want, a = g32(v, ARAM_ADDR); const uint8_t *s = aram(a, n * width);
    for (u32 i = 0; i < n; i++) *dst++ = !s ? 0 : width == 1 ? (s16)(s[i] << 8) : (s16)(s[2 * i] << 8 | s[2 * i + 1]);
    s32_(v, REMAINING, rem - n); s32_(v, ARAM_ADDR, a + n * width); want -= n; if (rem == n) v[END_REACHED] = 1;
  }
}
static void mram_samples(s16 *dst, u16 *v, u32 want) {
  const u32 a = g32(v, BASE) + v[CUR_POS] * 2u, rem = g32(v, REMAINING);
  if (want > rem) {
    get(dst, a, rem * 2); const s16 last = rem ? dst[rem - 1] : 0; for (u32 i = rem; i < want; i++) dst[i] = last;
    v[CUR_POS] = (u16)(v[CUR_POS] + rem); s32_(v, REMAINING, 0); v[DONE] = 1; return;
  }
  s32_(v, REMAINING, rem - want); v[BEFORE_LOOP] = (u16)(v[LOOP_START] - v[CUR_POS]); const u32 b = v[BEFORE_LOOP];
  if (want <= b) { get(dst, a, want * 2); v[CUR_POS] = (u16)(v[CUR_POS] + want); return; }
  get(dst, a, b * 2); s32_(v, BASE, g32(v, LOOP_ADDR)); v[CUR_POS] = (u16)(want - b); get(dst + b, g32(v, LOOP_ADDR), v[CUR_POS] * 2u);
}
static void load(Buf out, u16 *v) {
  const u32 ratio = v[RATIO];
  if (v[USE_CONST]) { for (int i = 0; i < N; i++) out[i] = (s16)v[CONST_SAMPLE]; return; }
  const u16 src = v[SOURCE]; if (src < 64) zelda_stats.sources |= 1ull << src;
  if (src == 0 || src == 3) { const int sh = src ? 2 : 1; u32 pos = (u32)v[POS_FRAC] << sh; for (int i = 0; i < N; i++) { out[i] = (pos >> 16) & ((1u << sh) - 1) ? -0x4000 : 0x4000; pos += ratio << (sh - 1); } v[POS_FRAC] = (u16)(pos >> sh); return; }
  if (src == 1) { u32 pos = v[POS_FRAC]; for (int i = 0; i < N; i++) { out[i] = (s16)pos; pos += ratio >> 1; } v[POS_FRAC] = (u16)pos; return; }
  if (src == 7 || src == 10 || src == 4 || src == 11 || src == 12) {
    const s16 *p = z.pattern + (src == 4 ? 0x40 : src == 11 ? 0x80 : src == 12 ? 0xc0 : 0); u32 pos = (u32)v[POS_FRAC] << 6; const u32 step = ratio << 5;
    for (int i = 0; i < N; i++) { out[i] = p[(pos >> 16) & 0x3f]; pos = (pos + step) % (0x40u << 16); if (src == 10) pos = ((pos << 10) + (u32)z.back_r[i] * ratio) >> 10; }
    v[POS_FRAC] = (u16)(pos >> 6); return;
  }
  static s16 raw[4 + 0x500 + 0x20]; memcpy(raw, v + RESAMPLE, 8);
  const u32 want = (v[POS_FRAC] + N * ratio) >> 12;
  if (want > 0x500) { memset(out, 0, sizeof(Buf)); return; }
  if (src == 8) pcm_samples(raw + 4, v, want, 1); else if (src == 16) pcm_samples(raw + 4, v, want, 2); else if (src == 5 || src == 9) afc_samples(raw + 4, v, want); else if (src == 33) mram_samples(raw + 4, v, want);
  else { memset(out, 0, sizeof(Buf)); zelda_stats.unknown++; return; }
  u32 pos = v[POS_FRAC];
  if (ratio >> 12 >= 4) for (int i = 0; i < N; i++) { pos += ratio; out[i] = raw[pos >> 12]; }
  else for (int i = 0; i < N; i++) { const s16 *c = z.resample + ((pos & 0xfff) >> 6) * 4, *in = raw + (pos >> 12); s64 s = 0; for (int j = 0; j < 4; j++) s += (s64)2 * c[j] * in[j]; out[i] = clamp(s >> 16); pos += ratio; }
  memcpy(v + RESAMPLE, raw + (pos >> 12), 8); v[CONST_SAMPLE] = (u16)out[N - 1]; v[POS_FRAC] = (u16)(pos & 0xfff);
}
static void voice(u32 id) {
  u16 v[0xc0]; get(v, z.vpb + id * 0x180, 0x180);
  if (!v[ENABLED] || v[DONE]) return;
  Buf in; load(in, v); zelda_stats.voices++;
  if (v[LP_COEFF]) {
    s32 y1 = v[RESET] ? 0 : (s16)v[LP_Y], x1 = v[RESET] ? 0 : (s16)v[LP_X]; const s32 c = v[LP_COEFF];
    for (int i = 0; i < N; i++) { const s32 x0 = in[i]; in[i] = clamp((((s64)(x0 - x1) * c) >> 7) + y1); y1 = in[i]; x1 = x0; }
    v[LP_Y] = (u16)y1; v[LP_X] = (u16)x1;
  }
  if (v[FILTERS] & 0x20) {
    const s16 *c = (s16 *)v + BIQUAD_C; s16 *h = (s16 *)v + BIQUAD;
    if (c[3] || c[2] || c[1] || c[0] != 0x7fff) for (int i = 0; i < N; i++) { const s16 x0 = in[i]; in[i] = clamp(((s64)c[0] * h[0] + (s64)c[1] * h[1] + (s64)c[2] * h[2] + (s64)c[3] * h[3]) >> 15); h[1] = h[0]; h[0] = x0; h[3] = h[2]; h[2] = in[i]; }
  }
  if (v[USE_DOLBY]) {
    s16 cur = (s16)v[DOLBY_CUR];
    if (v[END_REQUESTED]) { v[DOLBY_TARGET] = (u16)(cur / 2); if (!v[DOLBY_TARGET]) v[DONE] = 1; }
    const int x = (v[DOLBY_POS] >> 8) & 0x7f, y = v[DOLBY_POS] & 0x7f; const s32 r = z.sine[x], b = z.sine[y], l = z.sine[x ^ 0x7f], f = z.sine[y ^ 0x7f];
    s16 q[4] = { (s16)(l * f >> 16), (s16)(l * b >> 16), (s16)(r * f >> 16), (s16)(r * b >> 16) }; const s16 d = (s16)((s16)v[DOLBY_TARGET] - cur); const s32 rf = (s16)v[DOLBY_REVERB];
    s16 *dry[4] = { z.front_l, z.back_l, z.front_r, z.back_r }, *wet[4] = { z.front_lr, z.back_lr, z.front_rr, z.back_rr }; s16 dv[4];
    for (int i = 0; i < 4; i++) { dv[i] = (s16)((s64)(u16)q[i] * d >> 16); q[i] = (s16)(q[i] * cur >> 16); }
    for (int i = 0; i < 4; i++) add_ramp(dry[i], in, (s32)((u32)q[i] << 16), (s32)((u32)dv[i] << 16) / N);
    for (int i = 0; i < 4; i++) add_ramp(wet[i], in, (s32)((u32)(q[i] * rf >> 16) << 16), (s32)((u32)(dv[i] * rf >> 16) << 16) / N);
    v[DOLBY_CUR] = v[DOLBY_TARGET];
  } else {
    if (v[END_REQUESTED]) { int mute = 1; for (int i = 0; i < 6; i++) { u16 *c = v + CHAN + 4 * i; c[1] = (u16)((s16)c[2] / 2); mute &= !c[1]; } if (mute) v[DONE] = 1; }
    for (int i = 0; i < 6; i++) {
      u16 *c = v + CHAN + 4 * i; if (!c[0]) continue;                /* buffer, target volume, current volume */
      const s16 d = (s16)(c[1] - c[2]); const s32 step = (s32)((u32)d << 16) / N; if (!c[2] && !step) continue;
      s16 *to = buffer(c[0]); if (to) c[2] = (u16)(add_ramp(to, in, (s32)((u32)c[2] << 16), step) >> 16);
    }
  }
  if (!v[USE_CONST]) v[RESET] = 0;
  put(z.vpb + id * 0x180, v, 0x100);
}
static void finalize(void) {
  volume(z.front_l, z.volume, 4); volume(z.front_r, z.volume, 4);
  put(z.out_l, z.front_l, N * 2); put(z.out_r, z.front_r, N * 2); z.out_l += N * 2; z.out_r += N * 2;
  reverb(1); z.prepared = 0; zelda_stats.frames++;
}
static void ack(u32 sync) { hw_dsp_mail(0xdcd10004, 1); hw_dsp_mail(0xf3550000 | (sync & 0xffff), 0); }
static void render(void) {
  while (z.frame < z.frames) {
    if (!z.voice) prepare();
    for (; z.voice < z.voices && z.voice < 4096; z.voice++) { if ((int)z.voice >= z.max_voice) return; if (z.skip[z.voice >> 4] & (0x8000 >> (z.voice & 15))) voice(z.voice); }
    ack(0xff00 | z.frame); finalize(); z.voice = 0; z.max_voice = 0; z.frame++;
  }
  hw_dsp_mail(0xdcd10005, 1); z.can_exec = 0; z.frames = z.frame = 0;                       /* the next commands wait for the "continue" mail */
}
static void sync_mail(u32 m) { z.max_voice = (int)(((m >> 16 & 0xf) + 1) << 4); z.skip[m >> 16 & 0xff] = (u16)m; render(); }
static u32 word(void) { if (z.rd == z.wr) return 0; return z.q[z.rd++ & 63]; }
static void run(void) {
  while (!z.frames && z.can_exec && z.pending) {
    if (z.rd == z.wr) { z.pending = 0; return; }
    const u32 c = word(), sync = c >> 16; if (!(c >> 31)) continue;
    z.pending--;
    switch (c >> 24 & 0x7f) {
      case 0x01: { z.voices = c & 0xffff; z.vpb = word(); const u32 t = word(); get(z.resample, t, 0x200); get(z.pattern, t + 0x200, 0x200); get(z.sine, t + 0x400, 0x100); get(z.afc, word(), 0x40); z.rpb = word(); ack(sync); break; }
      case 0x02: z.frames = c >> 16 & 0xff; z.volume = (u16)c; z.out_l = word(); z.out_r = word(); z.frame = z.voice = 0; if (z.frames) { render(); const u32 n = z.n_early; z.n_early = 0; for (u32 k = 0; k < n && z.frames; k++) sync_mail(z.early[k]); return; } break;
      case 0x04: case 0x05: case 0x06: case 0x07: case 0x08: case 0x09: z.state = HALTED; zelda_stats.halted = c; return;
      case 0x0d: word(); ack(sync); break;
      case 0x00: case 0x03: case 0x0a: case 0x0b: case 0x0c: case 0x0f: ack(sync); break;
      default: z.state = HALTED; zelda_stats.halted = c; return;
    }
  }
}
void zelda_reset(void) { memset(&z, 0, sizeof z); z.can_exec = 1; }
void zelda_mail(uint32_t m) {
  switch (z.state) {
    case WAITING:
      if (m >> 31) { if ((m & 0xffff) == 3) { z.can_exec = 1; run(); } else { z.state = HALTED; zelda_stats.halted = m; } }   /* CDD10003 = continue */
      else if (!(m & 0xffff)) { z.state = z.frames ? RENDERING : EARLY; }
      else { z.state = WRITING; z.expect = m & 0xffff; }
      break;
    case RENDERING: z.state = WAITING; sync_mail(m); break;
    case EARLY: z.state = WAITING; if (z.pending && z.n_early < 32) z.early[z.n_early++] = m; zelda_stats.early++; break;   /* the CPU can get here before it answers the end of the last frame */
    case WRITING: z.q[z.wr++ & 63] = m; if (!--z.expect) { z.pending++; z.state = WAITING; run(); } break;
    default: break;
  }
}
