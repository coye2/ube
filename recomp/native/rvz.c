/* RVZ disc images (Dolphin's compressed format, docs/WiaAndRvz.md): GameCube discs, zstd or uncompressed. */
#ifndef _WIN32
#define _FILE_OFFSET_BITS 64
#define _POSIX_C_SOURCE 200809L
#include <sys/types.h>
#endif
#include "rvz.h"
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
size_t ZSTD_decompress(void *dst, size_t cap, const void *src, size_t n);   /* third_party/zstddeclib.c */
unsigned ZSTD_isError(size_t code);
#define SECTOR 0x8000u
#define SLOTS 32                                       /* decoded chunks kept (128 KiB each by default) */
typedef struct { uint64_t off, size; uint32_t group, count; } Raw;
typedef struct { uint64_t off; uint32_t size, packed; int comp; } Group;
struct Rvz {
  FILE *f; uint64_t size; uint32_t chunk, nraw, ngroup; int zstd; uint8_t dhead[0x80]; Raw *raw; Group *group;
  struct { int64_t key; uint64_t used; uint8_t *data; } slot[SLOTS]; uint64_t clock; int warned;
};
static uint32_t b32(const uint8_t *p) { return (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3]; }
static uint64_t b64(const uint8_t *p) { return (uint64_t)b32(p) << 32 | b32(p + 4); }
static int rd(FILE *f, uint64_t off, void *dst, size_t n) {
#ifdef _WIN32
  if (_fseeki64(f, (long long)off, SEEK_SET)) return 0;
#else
  if (fseeko(f, (off_t)off, SEEK_SET)) return 0;
#endif
  return fread(dst, 1, n, f) == n;
}
/* read `n` stored bytes and expand them to exactly `want` */
static uint8_t *expand(Rvz *r, uint64_t off, uint32_t n, size_t want, int comp) {
  uint8_t *in, *out;
  if (n > 0x10000000 || want > 0x10000000 || !(in = malloc(n + 1u))) return NULL;
  if (!rd(r->f, off, in, n)) { free(in); return NULL; }
  if (!comp) { if (n < want) { free(in); return NULL; } return in; }
  if (!(out = malloc(want + 1))) { free(in); return NULL; }
  const size_t got = ZSTD_decompress(out, want, in, n); free(in);
  if (ZSTD_isError(got) || got != want) { free(out); return NULL; }
  return out;
}
/* disc padding is stored as the seed of the generator that made it (lagged Fibonacci, 521/32) */
static void lfg_next(uint32_t *b) { for (int i = 0; i < 32; i++) b[i] ^= b[i + 521 - 32]; for (int i = 32; i < 521; i++) b[i] ^= b[i - 32]; }
static void junk(const uint8_t *seed, uint32_t skip, uint8_t *out, uint32_t n) {
  uint32_t b[521];
  for (int i = 0; i < 17; i++) b[i] = b32(seed + 4 * i);
  for (int i = 17; i < 521; i++) b[i] = (b[i - 17] << 23) ^ (b[i - 16] >> 9) ^ b[i - 1];
  for (int i = 0; i < 4; i++) lfg_next(b);
  for (; skip >= 521 * 4; skip -= 521 * 4) lfg_next(b);
  static const int sh[4] = { 24, 18, 8, 0 };
  for (uint32_t k = 0; k < n; k++, skip++) { if (skip == 521 * 4) { lfg_next(b); skip = 0; } out[k] = (uint8_t)(b[skip >> 2] >> sh[skip & 3]); }
}
static int unpack(const uint8_t *in, uint32_t n, uint8_t *out, uint32_t size, uint64_t disc_off) {
  uint32_t at = 0, o = 0;
  while (at + 4 <= n) {
    const uint32_t h = b32(in + at), len = h & 0x7fffffff, src = h >> 31 ? 68 : len; at += 4;
    if (len > size - o || src > n - at) return 0;
    if (h >> 31) junk(in + at, (uint32_t)((disc_off + o) % SECTOR), out + o, len); else memcpy(out + o, in + at, len);
    at += src; o += len;
  }
  return o == size;
}
Rvz *rvz_open(FILE *f, char *err, size_t errn) {
  uint8_t h[0x48 + 0xdc] = { 0 }; Rvz *r = calloc(1, sizeof *r); uint8_t *t = NULL;
  if (!r) return NULL;
  r->f = f; for (int k = 0; k < SLOTS; k++) r->slot[k].key = -1;
  if (!rd(f, 0, h, sizeof h) || memcmp(h, "RVZ\1", 4)) { snprintf(err, errn, "damaged .rvz header"); goto fail; }
  const uint8_t *d = h + 0x48; const uint32_t comp = b32(d + 4);
  r->size = b64(h + 0x24); r->chunk = b32(d + 0xc); memcpy(r->dhead, d + 0x10, 0x80); r->zstd = comp == 5;
  if (b32(d) == 2) { snprintf(err, errn, "this is a Wii disc; only GameCube discs are supported"); goto fail; }
  if (comp != 0 && comp != 5) { snprintf(err, errn, "this .rvz uses an old compression method (%u); in Dolphin convert it to RVZ with Zstandard", comp); goto fail; }
  r->nraw = b32(d + 0xb4); r->ngroup = b32(d + 0xc4);
  if (r->chunk < SECTOR || r->chunk > 0x2000000 || r->chunk % SECTOR || !r->nraw || r->nraw > 4096 || r->ngroup > 0x100000) goto bad;
  if (!(r->raw = calloc(r->nraw, sizeof *r->raw)) || !(r->group = calloc(r->ngroup + 1u, sizeof *r->group))) goto bad;
  if (!(t = expand(r, b64(d + 0xb8), b32(d + 0xc0), r->nraw * (size_t)0x18, r->zstd))) goto bad;
  for (uint32_t k = 0; k < r->nraw; k++) {
    const uint8_t *p = t + 0x18 * k; Raw *w = &r->raw[k]; const uint64_t off = b64(p), cut = off % SECTOR;
    w->off = off - cut; w->size = b64(p + 8) + cut; w->group = b32(p + 16); w->count = b32(p + 20);
    if (w->group > r->ngroup || w->count > r->ngroup - w->group) goto bad;
  }
  free(t);
  if (!(t = expand(r, b64(d + 0xc8), b32(d + 0xd0), r->ngroup * (size_t)0xc, r->zstd))) goto bad;
  for (uint32_t k = 0; k < r->ngroup; k++) { const uint8_t *p = t + 0xc * k; const uint32_t s = b32(p + 4); r->group[k] = (Group){ (uint64_t)b32(p) * 4, s & 0x7fffffff, b32(p + 8), s >> 31 }; }
  free(t); return r;
bad:
  snprintf(err, errn, "damaged .rvz tables");
fail:
  free(t); free(r->raw); free(r->group); free(r); return NULL;
}
static const uint8_t *chunk(Rvz *r, const Raw *w, uint32_t i) {
  const uint32_t g = w->group + i; int k, old = 0;
  for (k = 0; k < SLOTS; k++) { if (r->slot[k].key == (int64_t)g) { r->slot[k].used = ++r->clock; return r->slot[k].data; } if (r->slot[k].used < r->slot[old].used) old = k; }
  if (!r->slot[old].data && !(r->slot[old].data = malloc(r->chunk))) return NULL;
  uint8_t *out = r->slot[old].data; r->slot[old].key = -1;
  const uint64_t at = (uint64_t)i * r->chunk, left = w->size - at; const uint32_t size = left < r->chunk ? (uint32_t)left : r->chunk;
  const Group *q = &r->group[g];
  if (!q->size) memset(out, 0, size);                                       /* all zeros */
  else {
    const uint32_t want = q->packed ? q->packed : size; uint8_t *b = expand(r, q->off, q->size, want, q->comp && r->zstd);
    const int ok = b && (q->packed ? unpack(b, want, out, size, w->off + at) : (memcpy(out, b, size), 1));
    free(b); if (!ok) return NULL;
  }
  r->slot[old].key = g; r->slot[old].used = ++r->clock; return out;
}
void rvz_read(Rvz *r, uint64_t off, uint32_t len, uint8_t *dst) {
  while (len) {
    if (off < 0x80) { const uint32_t n = 0x80 - (uint32_t)off < len ? 0x80 - (uint32_t)off : len; memcpy(dst, r->dhead + off, n); off += n; dst += n; len -= n; continue; }
    const Raw *w = NULL; uint64_t next = UINT64_MAX;
    for (uint32_t k = 0; k < r->nraw; k++) { const Raw *q = &r->raw[k]; if (off >= q->off && off - q->off < q->size) { w = q; break; } if (q->off > off && q->off < next) next = q->off; }
    if (!w) { const uint32_t n = next - off < len ? (uint32_t)(next - off) : len; memset(dst, 0, n); off += n; dst += n; len -= n; continue; }
    const uint64_t rel = off - w->off, left = w->size - rel; const uint32_t i = (uint32_t)(rel / r->chunk), o = (uint32_t)(rel % r->chunk);
    uint32_t n = r->chunk - o; if (n > left) n = (uint32_t)left; if (n > len) n = len;
    const uint8_t *c = i < w->count ? chunk(r, w, i) : NULL;
    if (c) memcpy(dst, c + o, n);
    else { memset(dst, 0, n); if (!r->warned++) fprintf(stderr, "[disc] damaged .rvz data at disc offset %llx\n", (unsigned long long)off); }
    off += n; dst += n; len -= n;
  }
}
