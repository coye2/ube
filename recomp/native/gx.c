/* Graphics FIFO: follows the command stream (port of src/gx.js) and hands whole commands to a renderer (gxa.c). */
#include "runtime.h"
#include <stdlib.h>
void (*gx_on_projection)(const uint32_t *p);                          /* a new projection (7 words), while the game is still in the call that set it */
static const uint8_t COMP[8] = { 1, 1, 2, 2, 4, 0, 0, 0 }, COLOR[8] = { 2, 3, 4, 2, 3, 4, 0, 0 };
static uint32_t idx(uint32_t t) { return t == 2 ? 1 : t == 3 ? 2 : 0; }
static uint32_t u32(const uint8_t *p) { return (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3]; }

uint32_t gx_vertex_size(const GX *g, int f) {
  const uint32_t lo = g->cp[0x50], hi = g->cp[0x60], A = g->cp[0x70 + f], B = g->cp[0x80 + f], C = g->cp[0x90 + f];
  uint32_t n = 0;
  for (int k = 0; k < 9; k++) n += (lo >> k) & 1;                          /* matrix indices */
  const uint32_t pos = (lo >> 9) & 3, nrm = (lo >> 11) & 3, c0 = (lo >> 13) & 3, c1 = (lo >> 15) & 3;
  n += pos == 1 ? ((A & 1) ? 3 : 2) * COMP[(A >> 1) & 7] : idx(pos);
  if (nrm) { const uint32_t nbt = (A >> 9) & 1, three = A >> 31; n += nrm == 1 ? (nbt ? 9 : 3) * COMP[(A >> 10) & 7] : idx(nrm) * (nbt && three ? 3 : 1); }
  n += c0 == 1 ? COLOR[(A >> 14) & 7] : idx(c0);
  n += c1 == 1 ? COLOR[(A >> 18) & 7] : idx(c1);
  const uint32_t tex[8][2] = { { A >> 21, A >> 22 }, { B, B >> 1 }, { B >> 9, B >> 10 }, { B >> 18, B >> 19 }, { B >> 27, B >> 28 }, { C >> 5, C >> 6 }, { C >> 14, C >> 15 }, { C >> 23, C >> 24 } };
  for (int t = 0; t < 8; t++) { const uint32_t d = (hi >> (2 * t)) & 3; n += d == 1 ? ((tex[t][0] & 1) ? 2 : 1) * COMP[tex[t][1] & 7] : idx(d); }
  return n;
}
/* total size of the command at q, or how many bytes are needed to know it (then *known = 0) */
static size_t length(const GX *g, const uint8_t *q, size_t n, int *known) {
  const uint8_t op = q[0]; *known = 1;
  if (op == 0x08) return 6;
  if (op == 0x10) { if (n < 5) { *known = 0; return 5; } return 5 + 4 * ((size_t)(q[1] << 8 | q[2]) + 1); }
  if (op == 0x20 || op == 0x28 || op == 0x30 || op == 0x38 || op == 0x61) return 5;
  if (op == 0x40) return 9;
  if (op >= 0x80 && op < 0xc0) { if (n < 3) { *known = 0; return 3; } return 3 + (size_t)(q[1] << 8 | q[2]) * gx_vertex_size(g, op & 7); }
  return 1;
}
static size_t run(GX *g, const uint8_t *p, size_t n, int in_list, size_t *need);
static void exec(GX *g, const uint8_t *q, size_t len, int in_list) {
  const uint8_t op = q[0];
  if (g->on_cmd && op && op != 0x40) g->on_cmd(g->user, g, q, len);
  if (op == 0x00 || op == 0x44 || op == 0x48) return;                        /* NOP, invalidate vertex cache */
  if (op == 0x08) { g->cp[q[1]] = u32(q + 2); g->stats.cp++; return; }
  if (op == 0x10) {
    const uint32_t cnt = (q[1] << 8 | q[2]) + 1, a = q[3] << 8 | q[4];
    for (uint32_t k = 0; k < cnt && a + k < 0x1100; k++) g->xf[a + k] = u32(q + 5 + 4 * k);
    if (gx_on_projection && a <= 0x1020 && a + cnt > 0x1026) gx_on_projection(&g->xf[0x1020]);
    g->stats.xf++; return;
  }
  if (op >= 0x20 && op < 0x40 && !(op & 7)) return;                          /* indexed XF load: needed by the renderer, not modelled yet */
  if (op == 0x40) {
    const uint32_t a = u32(q + 1) & RAM_MASK, size = u32(q + 5); size_t need;
    if (!in_list && size && size < 0x400000 && a + size <= RAM_MASK + 1u) { g->stats.lists++; run(g, ppc_mem + a, size, 1, &need); }
    return;
  }
  if (op == 0x61) {
    const uint32_t reg = q[1], v = u32(q + 1) & 0xffffff; g->stats.bp++;
    if (reg == 0xfe) g->bp[0xfe] = v | 0x1000000;                            /* write mask for the next BP write */
    else { const uint32_t m = (g->bp[0xfe] & 0x1000000) ? g->bp[0xfe] & 0xffffff : 0xffffff; g->bp[reg] = (g->bp[reg] & ~m) | (v & m); g->bp[0xfe] = 0; }
    if (g->on_bp) g->on_bp(g->user, reg, v);
    if (reg == 0x52) for (int k = 0; k < 12; k++) if (!g->copies[k].n || (g->copies[k].trigger == v && g->copies[k].dest == g->bp[0x4b])) { g->copies[k].trigger = v; g->copies[k].dest = g->bp[0x4b]; g->copies[k].n++; g->copies[k].last = g->now; break; }
    if (reg == 0x52 && (v & 0x4000)) { g->stats.xfb_copies++; if (g->on_frame) g->on_frame(g->user, g); }
    return;
  }
  if (op >= 0x80 && op < 0xc0) {
    const uint32_t cnt = q[1] << 8 | q[2];
    g->stats.draws++; g->stats.vertices += cnt;
    return;
  }
  g->stats.bad++;                                                           /* unknown: drop the byte and resync */
}
/* executes every complete command, returns bytes consumed; *need = size the remaining bytes must reach */
static size_t run(GX *g, const uint8_t *p, size_t n, int in_list, size_t *need) {
  size_t at = 0; *need = 1;
  while (at < n) {
    int known; const size_t len = length(g, p + at, n - at, &known);
    if (!known || len > n - at) { *need = len; break; }
    exec(g, p + at, len, in_list); at += len;
  }
  return at;
}
void gx_push(GX *g, int size, uint32_t v) {
  if (g->n + 4 > g->cap) { g->cap = g->cap ? g->cap * 2 : 1 << 16; g->q = realloc(g->q, g->cap); if (!g->q) abort(); }
  g->stats.bytes += size;
  for (int i = size - 1; i >= 0; i--) g->q[g->n++] = (uint8_t)(v >> (8 * i));
  if (g->n < g->need) return;
  const size_t used = run(g, g->q, g->n, 0, &g->need);
  g->n -= used; if (used && g->n) memmove(g->q, g->q + used, g->n);
}
