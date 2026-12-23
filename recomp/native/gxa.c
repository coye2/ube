#include "gxa.h"
#include <math.h>
#include <stdlib.h>
/* Aurora's extension commands (include/dolphin/gx/GXAurora.h): 0x50, u16 id, big-endian payload */
enum { A_ARRAYBASE = 0x10, A_TEXOBJ = 0x30, A_TLUT = 0x31, A_DESTROY_COPY = 0x34, A_COPY_SRC = 0x35, A_COPY_DST = 0x36, A_COPY_DEST = 0x37, A_DISP_SRC = 0x3b };
#define RAMSIZE (RAM_MASK + 1u)
static GxaSink sink;
static uint32_t cp[256], bp[256], xf[0x1100];
static uint8_t *out; static size_t nout, cout;
static uint8_t tmem[1 << 20];                                             /* palettes, copied when the game loads them */
static uint8_t pal[4 << 20]; static size_t npal;                            /* palettes in use by commands that have not run yet */
static uint32_t tlut_entries[1024]; static uint32_t tex_gen = 1;
static unsigned tex_dirty = 0xff;
static struct { uint32_t base, size; } sent[16];
static struct Max { uint32_t key, max; } maxes[1 << 13];                  /* highest index seen per array: keeps uploads from growing draw by draw */
static struct Hash { uint32_t addr, size, gen; uint64_t h; } hashes[1 << 12];
static struct Copy { uint32_t addr, size; uint64_t h; } copies[256]; static int ncopies;
static uint32_t copy_w, copy_h;

static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3]; }
static void put(const void *p, size_t n) {
  if (nout + n > cout) { cout = (nout + n) * 2 + 65536; if (!(out = realloc(out, cout))) abort(); }
  memcpy(out + nout, p, n); nout += n;
}
static void p8(uint32_t v) { const uint8_t b = (uint8_t)v; put(&b, 1); }
static void p16(uint32_t v) { const uint8_t b[2] = { (uint8_t)(v >> 8), (uint8_t)v }; put(b, 2); }
static void p32(uint32_t v) { v = __builtin_bswap32(v); put(&v, 4); }
static void p64(uint64_t v) { v = __builtin_bswap64(v); put(&v, 8); }
static void ext(uint32_t id) { p8(0x50); p16(id); }
void gxa_flush(void) { if (nout) { sink.commands(out, (uint32_t)nout); nout = 0; } }
static uint64_t hash(uint32_t a, uint32_t n) {
  uint64_t h = n * 0x9e3779b97f4a7c15ull; const uint8_t *p = ppc_mem + a; uint32_t k = 0;
  for (; k + 8 <= n; k += 8) { uint64_t v; memcpy(&v, p + k, 8); h = (h ^ v) * 0xff51afd7ed558ccdull; h ^= h >> 32; }
  for (; k < n; k++) h = (h ^ p[k]) * 0x100000001b3ull;
  return h;
}
static uint64_t cached_hash(uint32_t a, uint32_t n) {                       /* valid until the game invalidates its texture cache or a frame ends */
  struct Hash *e = &hashes[((a >> 5) * 2654435761u ^ n) >> 7 & 4095];
  if (e->addr != a || e->size != n || e->gen != tex_gen) { e->addr = a; e->size = n; e->gen = tex_gen; e->h = hash(a, n); }
  return e->h;
}
static uint32_t id32(uint64_t h) { const uint32_t v = (uint32_t)(h ^ h >> 32); return v ? v : 1; }

/* ---- XF: Aurora takes whole matrices / register blocks, the hardware any range ---- */
static int flat_mode;
static uint32_t shift2(uint32_t v) { float f; memcpy(&f, &v, 4); f -= 2.0f; memcpy(&v, &f, 4); return v; }
static void xf_block(uint32_t a, uint32_t n) {
  if (a == 0x1020) flat_mode = 0;
  if (a == 0x101a) {                                                        /* viewport centre: screen (0,0) is 342 on the console, 340 in Aurora */
    p8(0x10); p32((n - 1) << 16 | a); for (uint32_t k = 0; k < n; k++) p32(k == 3 || k == 4 ? shift2(xf[a + k]) : xf[a + k]);
    return;
  }
  if (a >= 0x1050 && a < 0x1058 && !(xf[0x1012] & 1)) { p8(0x10); p32(a); p32(61); return; }   /* second texture transform switched off = identity (Aurora always applies it) */
  p8(0x10); p32((n - 1) << 16 | a); for (uint32_t k = 0; k < n; k++) p32(xf[a + k]);
}
static int cam_new;                                                        /* a projection was loaded since the last draw */
static void xf_changed(uint32_t a, uint32_t n) {
  if (a <= 0x1026 && a + n > 0x1020) cam_new = 1;
  const uint32_t end = a + n;
  while (a < end) {
    uint32_t s = a, u = 1;
    if (a < 0xf0) { s = a / 12 * 12; u = 12; }
    else if (a < 0x100) { s = 0xf0; u = 12; if (a >= 0xfc) { a = 0x100; continue; } }
    else if (a >= 0x400 && a < 0x45a) { s = 0x400 + (a - 0x400) / 9 * 9; u = 9; }
    else if (a >= 0x500 && a < 0x5f0) { s = 0x500 + (a - 0x500) / 12 * 12; u = 12; }
    else if (a >= 0x5f4 && a < 0x600) { s = 0x5f4; u = 12; }
    else if (a >= 0x600 && a < 0x680) { s = a & ~15u; u = 16; }
    else if (a < 0x1000) { a++; continue; }
    else if (a >= 0x101a && a < 0x1020) { s = 0x101a; u = 6; }
    else if (a >= 0x1020 && a < 0x1027) { s = 0x1020; u = 7; }
    xf_block(s, u); a = s + u;
    if (s == 0x1012) for (uint32_t k = 0; k < 8; k++) xf_block(0x1050 + k, 1);
  }
}
static void xf_write(uint32_t a, const uint8_t *d, uint32_t n) {
  if (a >= 0x1100) return;
  if (n > 0x1100 - a) n = 0x1100 - a;
  for (uint32_t k = 0; k < n; k++) xf[a + k] = be32(d + 4 * k);
  xf_changed(a, n);
}

/* ---- textures ---- */
static uint32_t level_size(uint32_t fmt, uint32_t w, uint32_t h) {
  static const uint8_t bw[16] = { 8, 8, 8, 4, 4, 4, 4, 0, 8, 8, 4, 0, 0, 0, 8, 0 }, bh[16] = { 8, 4, 4, 4, 4, 4, 4, 0, 8, 4, 4, 0, 0, 0, 8, 0 };
  if (!bw[fmt]) return 0;
  return (w + bw[fmt] - 1) / bw[fmt] * ((h + bh[fmt] - 1) / bh[fmt]) * (fmt == 6 ? 64 : 32);
}
/* textures seen, for the HD pack maker: records of {length, BTI header with this texture's key in its unused bytes 0x10-0x17, palette, data} */
static FILE *seen_f; static uint64_t *seen_keys; static struct { uint32_t addr, n; } seen_at[4096]; static uint32_t seen_n;
static int seen_add(uint64_t k) { if (!k) k = 1; uint32_t i = (uint32_t)(k * 0x9e3779b97f4a7c15ull >> 48); while (seen_keys[i]) { if (seen_keys[i] == k) return 0; i = (i + 1) & 0xffff; } if (seen_n >= 50000) return 0; seen_keys[i] = k; seen_n++; return 1; }
int gxa_seen(const char *file) {
  if (!(seen_keys = calloc(65536, sizeof *seen_keys))) return 0;
  FILE *f = fopen(file, "rb"); long good = 0, end = 0;
  if (f) { uint8_t h[0x24]; fseek(f, 0, SEEK_END); end = ftell(f); fseek(f, 0, SEEK_SET);
    while (fread(h, 1, sizeof h, f) == sizeof h) { const long n = (long)(h[0] << 24 | h[1] << 16 | h[2] << 8 | h[3]); if (n < 0x20 || n > 1 << 24 || good + 4 + n > end) break; uint64_t k; memcpy(&k, h + 0x14, 8); seen_add(k); good += 4 + n; if (fseek(f, good, SEEK_SET)) break; }
    fclose(f); }
  seen_f = fopen(file, good && good == end ? "ab" : "wb"); if (good != end) { memset(seen_keys, 0, 65536 * sizeof *seen_keys); seen_n = 0; }   /* cut off by a crash: starts over */
  fprintf(stderr, "textures seen before: %u\n", seen_n); return seen_f != NULL;
}
static void seen_texture(uint32_t a, uint32_t w, uint32_t h, uint32_t fmt, uint32_t levels, uint32_t size, uint32_t m0, uint64_t key, const uint8_t *pal, uint32_t npal, uint32_t palfmt) {
  if (w < 8 || h < 8 || w > 1024 || h > 1024) return;
  for (int k = 0; k < ncopies; k++) if (copies[k].addr == a) return;                       /* a copy of the screen */
  if (!seen_add(key)) return;
  const uint32_t s = (a >> 5) * 2654435761u >> 20; if (seen_at[s].addr != a) { seen_at[s].addr = a; seen_at[s].n = 0; } if (++seen_at[s].n > 40) return;   /* a picture made anew all the time */
  const uint32_t at = 0x20 + ((npal * 2 + 31) & ~31u), n = at + size; uint8_t hd[0x24] = { n >> 24, n >> 16, n >> 8, n, fmt, 1, w >> 8, w, h >> 8, h, m0 & 3, m0 >> 2 & 3, npal > 0, palfmt, npal >> 8, npal, 0, 0, 0, 0x20 };
  memcpy(hd + 0x14, &key, 8); hd[0x1c] = levels; hd[0x20] = at >> 24; hd[0x21] = at >> 16; hd[0x22] = at >> 8; hd[0x23] = at; static const uint8_t zero[32];
  fwrite(hd, 1, sizeof hd, seen_f); if (npal) { fwrite(pal, 1, npal * 2, seen_f); fwrite(zero, 1, at - 0x20 - npal * 2, seen_f); } fwrite(ppc_mem + a, 1, size, seen_f); fflush(seen_f);
}
static void drop_copy(int k) { ext(A_DESTROY_COPY); p64((uint64_t)(uintptr_t)(ppc_mem + copies[k].addr)); copies[k] = copies[--ncopies]; }
/* names over the players: a hero is told by the texture it is drawn with, and whose it is by the portraits in the corners (left = player 1) */
static struct { uint64_t h; int who; } people[64]; static int npeople; static int tex_who[8] = { -1, -1, -1, -1, -1, -1, -1, -1 };
static struct { float l, r, top; int n, seen; float x, y; } hero[6]; static int own[2] = { -1, -1 }, own_seen[2];
int gxa_people(const char *file) { FILE *f = fopen(file, "r"); unsigned long long h; int w; if (!f) return 0; while (npeople < 64 && fscanf(f, "%llx %d", &h, &w) == 2) { people[npeople].h = h; people[npeople++].who = w; } fclose(f); return npeople; }
static void bind_texture(int i, int lookup) {                                /* lookup: used to shift other textures, not a picture */
  const uint32_t b = (i < 4 ? 0x80u : 0xa0u) + (i & 3), m0 = bp[b], m1 = bp[b + 4], i0 = bp[b + 8], a = (bp[b + 0x14] & 0xffffff) << 5 & RAM_MASK;
  const uint32_t w = (i0 & 0x3ff) + 1, h = (i0 >> 10 & 0x3ff) + 1, fmt = i0 >> 20 & 15; const int mips = (m0 >> 5 & 3) != 0;
  uint32_t size = 0, lw = w, lh = h, levels = mips ? ((m1 >> 8 & 0xff) + 15) / 16 + 1 : 1;
  for (uint32_t l = 0; l < levels && l < 11; l++) { size += level_size(fmt, lw, lh); if (lw == 1 && lh == 1) break; lw = lw > 1 ? lw / 2 : 1; lh = lh > 1 ? lh / 2 : 1; }
  if (!size || !a || size > RAMSIZE - a) return;
  for (int k = 0; k < ncopies; k++) if (copies[k].addr == a) { if (cached_hash(a, copies[k].size) != copies[k].h) drop_copy(k); break; }   /* the CPU has overwritten a screen copy */
  uint64_t content = cached_hash(a, size), id = ((uint64_t)a << 32 | (i0 & 0xffffff)) * 0x9e3779b97f4a7c15ull ^ (uint64_t)levels << 7;
  const int ci = fmt >= 8 && fmt <= 10; uint64_t key = (content ^ i0) * 0x9e3779b97f4a7c15ull ^ levels; const uint8_t *seen_pal = NULL; uint32_t seen_npal = 0, seen_pf = 0;
  if (ci) {
    const uint32_t t = bp[b + 0x18], slot = t & 0x3ff, tf = t >> 10 & 3, off = 0x80000 + (slot << 9);
    uint32_t n = fmt == 8 ? 16 : fmt == 9 ? 256 : 16384; if (tlut_entries[slot] && n > tlut_entries[slot]) n = tlut_entries[slot];
    if (n > (sizeof tmem - off) / 2) n = (uint32_t)(sizeof tmem - off) / 2;
    uint64_t ph = 0x9e3779b97f4a7c15ull ^ tf; for (uint32_t k = 0; k < n; k++) ph = (ph ^ (tmem[off + 2 * k] << 8 | tmem[off + 2 * k + 1])) * 0x100000001b3ull;
    if (npal + 2 * n > sizeof pal) { gxa_flush(); sink.sync(); npal = 0; }
    uint8_t *const mine = pal + npal; memcpy(mine, tmem + off, 2 * n); npal += (2 * n + 31) & ~31u;
    ext(A_TLUT); p8(i); p64((uint64_t)(uintptr_t)mine); p32(tf); p16(n); p32(id32(ph ^ n)); p32(id32(ph));
    id ^= ph * 31; key ^= ph * 31; seen_pal = mine; seen_npal = n; seen_pf = tf;
  }
  if (seen_f && !lookup) seen_texture(a, w, h, fmt, levels, size, m0, key, seen_pal, seen_npal, seen_pf);
  tex_who[i] = -1; for (int k = 0; k < npeople; k++) if (people[k].h == content) { tex_who[i] = people[k].who; break; }
  p8(0x61); p32(b << 24 | m0); p8(0x61); p32((b + 4) << 24 | m1); p8(0x61); p32((b + 8) << 24 | i0);
  ext(A_TEXOBJ); p8(i); p64((uint64_t)(uintptr_t)(ppc_mem + a)); p32(w); p32(h); p32(fmt); p32(ci ? i : 0); p8(mips); p32(id32(id)); p32(id32(content));
  tex_dirty &= ~(1u << i);
}
static void bind_textures(void) {                                           /* only the maps the TEV stages of this draw sample */
  unsigned used = 0; const uint32_t gen = bp[0], stages = (gen >> 10 & 15) + 1, ind = gen >> 16 & 7;
  for (uint32_t s = 0; s < stages; s++) { const uint32_t r = bp[0x28 + s / 2] >> (s & 1 ? 12 : 0); if (r & 0x40) used |= 1u << (r & 7); }
  unsigned look = 0; for (uint32_t s = 0; s < ind; s++) look |= 1u << (bp[0x27] >> (6 * s) & 7);
  used |= look;
  used &= tex_dirty;
  for (int i = 0; used; i++, used >>= 1) if (used & 1) bind_texture(i, look >> i & 1);
}
static void tlut_load(uint32_t v) {
  const uint32_t src = (bp[0x64] & 0x1fffff) << 5 & RAM_MASK, slot = v & 0x3ff, n = (v >> 10 & 0x7ff) * 32, off = 0x80000 + (slot << 9);
  if (n && n <= RAMSIZE - src && n <= sizeof tmem - off) memcpy(tmem + off, ppc_mem + src, n);
  tlut_entries[slot] = n / 2; tex_dirty = 0xff;
}

/* ---- copies out of the frame buffer ---- */
static int npeople; static void flat_set(int mode), backdrop_frame(void), people_frame(void); extern float gxa_wide;
static void efb_copy(uint32_t v) {
  const uint32_t x = bp[0x49] & 0x3ff, y = bp[0x49] >> 10 & 0x3ff, w = (bp[0x4a] & 0x3ff) + 1, h = (bp[0x4a] >> 10 & 0x3ff) + 1;
  if (v & 0x4000) {
    backdrop_frame(); if (npeople) people_frame(); gxa_flush(); if (sink.before_copy) sink.before_copy();
    ext(A_DISP_SRC); p32(x); p32(y); p32(w); p32(h); p8(0x61); p32(0x52000000 | (v & 0xffffff));
    gxa_flush(); sink.sync(); copy_w = w; copy_h = h; sink.frame(w, h);
    tex_gen++; tex_dirty = 0xff; memset(sent, 0, sizeof sent);
    return;
  }
  const uint32_t tp = v >> 3 & 15, f = tp >> 1 | (tp & 1) << 3, half = v >> 9 & 1, a = (bp[0x4b] & 0xffffff) << 5 & RAM_MASK, dw = w >> half, dh = h >> half;
  static const uint8_t ctf[16] = { 0x20, 0x28, 0x22, 0x23, 4, 5, 6, 0x27, 0x28, 0x29, 0x2a, 0x2b, 0x2c, 0x20, 0x20, 0x20 }, ztf[16] = { 0x30, 0x11, 0x11, 0x13, 0x13, 0x13, 0x16, 0x11, 0x11, 0x39, 0x3a, 0x13, 0x3c, 0x11, 0x11, 0x11 };
  const uint32_t fmt = (bp[0x43] & 7) == 3 ? ztf[f] : (v >> 15 & 1) && f < 4 ? f : ctf[f];
  ext(A_COPY_SRC); p32(x); p32(y); p32(w); p32(h);
  ext(A_COPY_DST); p32(dw); p32(dh); p32(fmt); p8(0);
  ext(A_COPY_DEST); p64((uint64_t)(uintptr_t)(ppc_mem + a));
  p8(0x61); p32(0x52000000 | (v & 0xffffff));
  static const uint8_t base[16] = { 0, 1, 2, 3, 4, 5, 6, 1, 1, 1, 1, 3, 3, 0, 0, 0 };   /* storage size of what the console writes */
  uint32_t size = level_size(base[f], dw, dh); if (size > RAMSIZE - a) size = RAMSIZE - a;
  int k = 0; while (k < ncopies && copies[k].addr != a) k++;
  if (k == 256) { drop_copy(0); k = ncopies; }
  if (k == ncopies) ncopies++;
  copies[k] = (struct Copy){ a, size, hash(a, size) };
  tex_gen++; tex_dirty = 0xff;
}

static void bp_write(uint32_t v) {
  const uint32_t r = v >> 24;
  if (r == 0xfe) { bp[0xfe] = v | 0x1000000; return; }
  const uint32_t m = bp[0xfe] & 0x1000000 ? bp[0xfe] & 0xffffff : 0xffffff; bp[0xfe] = 0;
  v = bp[r] = (bp[r] & ~m & 0xffffff) | (v & m);
  if ((r >= 0x80 && r < 0x9c) || (r >= 0xa0 && r < 0xbc)) { tex_dirty |= 1u << ((r & 3) + (r >= 0xa0 ? 4 : 0)); return; }
  switch (r) {
    case 0x45: case 0x47: case 0x48: case 0x64: case 0x49: case 0x4a: case 0x4b: case 0x4d: case 0x4e: case 0x53: case 0x54: return;   /* sync tokens; copy and palette setup */
    case 0x20: case 0x21: if (flat_mode) flat_mode = -1; p8(0x61); p32(r << 24 | v); return;
    case 0x65: tlut_load(v); return;
    case 0x66: tex_gen++; tex_dirty = 0xff; return;                        /* texture cache invalidate */
    case 0x59: p8(0x61); p32(0x59000000 | (-(v & 0x3ff) & 0x3ff) | (-(v >> 10 & 0x3ff) & 0x3ff) << 10); return;   /* scissor offset: Aurora adds it, the console subtracts */
    case 0x52: efb_copy(v); return;
    default: p8(0x61); p32(r << 24 | v);
  }
}

/* ---- widescreen ---- */
float gxa_wide = 1; int gxa_edge, gxa_3d;
static float flat_wide;                               /* 0 = registers as the game set them, 1 = narrowed to the middle, 2 = left, 3 = right */
static float xff(uint32_t a) { float f; memcpy(&f, &xf[a], 4); return f; }
static void pf(float f) { uint32_t v; memcpy(&v, &f, 4); p32(v); }
static void flat_set(int mode) {
  if (mode == flat_mode && (!mode || flat_wide == gxa_wide)) return;
  if (mode == 4) { if (flat_mode) flat_set(0); p8(0x10); p32(6 << 16 | 0x1020); for (uint32_t k = 0; k < 4; k++) pf(xff(0x1020 + k) * gxa_wide); for (uint32_t k = 4; k < 7; k++) p32(xf[0x1020 + k]); flat_mode = 4; flat_wide = gxa_wide; return; }
  const float s = mode ? 1 / gxa_wide : 1, d = mode == 2 ? s - 1 : mode == 3 ? 1 - s : 0;
  p8(0x10); p32(6 << 16 | 0x1020); pf(xff(0x1020) * s); pf(xff(0x1021) * s + d); for (uint32_t k = 2; k < 7; k++) p32(xf[0x1020 + k]);
  int x0 = (int)(bp[0x20] >> 12 & 0x7ff) - 342, x1 = (int)(bp[0x21] >> 12 & 0x7ff) - 342 + 1;
  if (mode && !(x0 <= 0 && x1 >= 640)) { x0 = (int)floorf(320 + (x0 - 320) * s + d * 320); x1 = (int)ceilf(320 + (x1 - 320) * s + d * 320); }
  p8(0x61); p32(0x20000000 | (bp[0x20] & 0x7ff) | (uint32_t)((x0 + 342) & 0x7ff) << 12); p8(0x61); p32(0x21000000 | (bp[0x21] & 0x7ff) | (uint32_t)((x1 + 342 - 1) & 0x7ff) << 12);
  flat_mode = mode; flat_wide = gxa_wide;
}
/* 3D drawing of a frame, seen as a whole: does it stay clear of the sides? Then it is a backdrop made for 4:3 */
int gxa_backdrop; float gxa_zoom = 1; static float bd_l, bd_r; static int bd_any, bd_done;
/* the same for every camera of a frame by itself: one whose picture ends just inside the old 4:3 sides (the swirl behind the pause menu) is enlarged evenly */
static struct Cam { float l, r; int done, run, zoom; } cams[12]; static int cam_n = -1;
static int lines[2], line_off[2];                       /* small pieces (letters) in the middle at the top / bottom: a line of text may reach into the corners */
int gxa_corners; static int corners_on, panel;          /* a level is being shown and no menu or message box is open */
static void backdrop_frame(void) {
  for (int e = 0; e < 2; e++) { line_off[e] = lines[e] > 3 ? 20 : line_off[e] ? line_off[e] - 1 : 0; lines[e] = 0; }
  static int calm; if (!gxa_corners || !bd_any || !bd_done || panel) corners_on = calm = 0; else if (++calm >= 8) corners_on = 1; panel = 0;
  static int run; const int is = bd_any && !bd_done; if (!bd_any) return;                /* nothing 3D: as before */
  if (is == gxa_backdrop) run = 0; else if (++run >= (is ? 2 : 6)) { gxa_backdrop = is; run = 0; }
  bd_any = bd_done = 0; bd_l = bd_r = 0;
  for (int k = 0; k < 12; k++) { struct Cam *c = &cams[k]; const int fits = k <= cam_n && !c->done && c->l < -0.74f && c->l > -1.02f && c->r > 0.74f && c->r < 1.02f; if (fits == c->zoom) c->run = 0; else if (++c->run >= 3) { c->zoom = fits; c->run = 0; } c->l = c->r = 0; c->done = 0; }
  cam_n = -1; cam_new = 1;
}
/* which of them a draw needs: looks at where its corners land on the screen */
static int flat_kind(const uint8_t *q, uint32_t count, uint32_t vs, uint32_t lo, uint32_t A) {
  if (gxa_3d && xf[0x1026] == 0 && fabsf(xff(0x101a)) >= 300) return 1;      /* the game's camera is still 4:3: the wider view is made here */
  const int solid = xf[0x1026] == 0; struct Cam *cam = NULL;
  if (solid && fabsf(xff(0x101a)) >= 300) { if (cam_new && cam_n < 11) cam_n++; cam_new = 0; cam = &cams[cam_n < 0 ? 0 : cam_n]; if (cam->done && bd_done) return 0; }
  const int zoomed = cam && cam->zoom && gxa_zoom < 1.001f ? 4 : 0;
  if (fabsf(xff(0x101a)) < 300) return 0;                /* 3D, or a small off-screen picture */
  const uint32_t ty = lo >> 9 & 3, ct = A >> 1 & 7, sz = ct == 4 ? 4 : ct >= 2 ? 2 : 1, dim = (A & 1) ? 3 : 2; if (!ty || ct > 4) return 0;
  uint32_t o = 0; for (int k = 0; k < 9; k++) o += lo >> k & 1;
  float cx[4], cy[4]; if (solid) bd_any = 1;
  const float sc = ct == 4 ? 1 : 1.0f / (float)(1u << (A >> 4 & 31)); float l = 1e9f, r = -1e9f, t = 1e9f, b = -1e9f; const uint8_t *v = q + 3;
  for (uint32_t n = 0; n < count; n++, v += vs) {
    const uint8_t *p = v + o;
    if (ty > 1) { const uint32_t i = ty == 3 ? p[0] << 8 | p[1] : p[0], a = (cp[0xa0] + i * (cp[0xb0] & 0xff)) & RAM_MASK; if (i == (ty == 3 ? 0xffffu : 0xffu)) continue; p = ppc_mem + a; }
    float c[3] = { 0, 0, 0 };
    for (uint32_t k = 0; k < dim; k++, p += sz) { if (ct == 4) { const uint32_t w = be32(p); memcpy(&c[k], &w, 4); } else c[k] = sc * (ct == 0 ? p[0] : ct == 1 ? (int8_t)p[0] : ct == 2 ? p[0] << 8 | p[1] : (int16_t)(p[0] << 8 | p[1])); }
    const uint32_t m = ((lo & 1) ? v[0] & 63 : cp[0x30] & 63) * 4; if (m > 0xf4) return 0;
    const float x = xff(m) * c[0] + xff(m + 1) * c[1] + xff(m + 2) * c[2] + xff(m + 3), y = xff(m + 4) * c[0] + xff(m + 5) * c[1] + xff(m + 6) * c[2] + xff(m + 7);
    if (solid) {
      const float z = xff(m + 8) * c[0] + xff(m + 9) * c[1] + xff(m + 10) * c[2] + xff(m + 11); if (z > -0.01f) { bd_done = cam->done = 1; return 0; }
      const float X = (xff(0x1020) * x + xff(0x1021) * z) / -z / gxa_zoom; if (X < bd_l) bd_l = X; if (X > bd_r) bd_r = X; if (X < cam->l) cam->l = X; if (X > cam->r) cam->r = X; if (cam->l < -1.02f || cam->r > 1.02f) cam->done = 1; if (bd_l < -1.02f && bd_r > 1.02f) bd_done = 1; if (cam->done && bd_done) return 0; continue;
    }
    const float X = xff(0x1020) * x + xff(0x1021), Y = xff(0x1022) * y + xff(0x1023); if (X < l) l = X; if (X > r) r = X; if (Y < t) t = Y; if (Y > b) b = Y;
    if (n < 4) { cx[n] = X; cy[n] = Y; }
  }
  if (solid) return zoomed;
  if (l <= -0.97f && r >= 0.97f) {                                          /* full width stays; a tilted panel is not a backdrop */
    const float ex = (r - l) * 0.03f, ey = (b - t) * 0.03f; int straight = 1;
    if (count <= 4) for (uint32_t n = 0; n < count; n++) straight &= (cx[n] - l < ex || r - cx[n] < ex) && (cy[n] - t < ey || b - cy[n] < ey);
    return !straight;
  }
  if (t <= -0.95f && b >= 0.95f && r - l >= 1.2f) return 0;                  /* a large piece of a backdrop, higher than the screen (the pause menu's turning leaves) */
  if (gxa_corners && l < -0.3f && r > 0.3f && ((r - l > 1.1f && b - t > 0.2f) || (r - l > 0.8f && b - t > 0.9f))) panel = 1;     /* a menu; small hint boxes do not reach the corners */
  if (gxa_corners && r - l < 0.15f && b - t < 0.2f && l > -0.4f && r < 0.4f) { const float y = (t + b) / 2; if (y < -0.4f) lines[0]++; else if (y > 0.4f) lines[1]++; }
  if (corners_on) { const float x = (l + r) / 2, y = (t + b) / 2; if (fabsf(y) > 0.4f && r - l < 1 && !line_off[y > 0]) { if (x < -0.5f) return 2; if (x > 0.5f) return 3; } }
  if (gxa_edge) { const float x = (l + r) / 2, y = (t + b) / 2; if (fabsf(y) > 0.3f) { if (x < -0.25f) return 2; if (x > 0.25f) return 3; } }
  return 1;
}

static void people_frame(void) {
  for (int k = 0; k < 6; k++) { if (hero[k].n > 12) { const float x = (hero[k].l + hero[k].r) / 2, y = hero[k].top, f = hero[k].seen ? 0.45f : 1; hero[k].x += (x - hero[k].x) * f; hero[k].y += (y - hero[k].y) * f; hero[k].seen = 4; } else if (hero[k].seen) hero[k].seen--; hero[k].n = 0; }
  for (int k = 0; k < 2; k++) if (own_seen[k] && !--own_seen[k]) own[k] = -1;
}
void gxa_tags(GxaTag t[2]) { for (int k = 0; k < 2; k++) { const int w = own[k]; t[k].who = w; t[k].on = w >= 0 && hero[w].seen && fabsf(hero[w].x) < 1.05f && fabsf(hero[w].y) < 1.05f; if (t[k].on) { t[k].x = hero[w].x; t[k].y = -hero[w].y; } } }
static void people_draw(const uint8_t *q, uint32_t count, uint32_t vs, uint32_t lo, uint32_t hi, uint32_t A) {
  const int who = tex_who[bp[0x28] & 7]; if (who < 0 || !(bp[0x28] & 0x40) || fabsf(xff(0x101a)) < 300) return;
  const int solid = xf[0x1026] == 0; if (who == 100 ? solid || count > 8 : !solid) return;
  static const uint8_t comp[8] = { 1, 1, 2, 2, 4, 0, 0, 0 }, color[8] = { 2, 3, 4, 2, 3, 4, 0, 0 };
  const uint32_t ty = lo >> 9 & 3, ct = A >> 1 & 7, sz = comp[ct], dim = (A & 1) ? 3 : 2; if (!ty || ct > 4) return; uint32_t o = 0; for (int k = 0; k < 9; k++) o += lo >> k & 1;
  const float sc = ct == 4 ? 1 : 1.0f / (float)(1u << (A >> 4 & 31)); const uint8_t *v = q + 3; float l = 1e9f, r = -1e9f, top = -1e9f, u0 = 1e9f, u1 = -1e9f; uint32_t good = 0;
  for (uint32_t n = 0; n < count; n++, v += vs) {
    const uint8_t *p = v + o; uint32_t at = o + (ty == 1 ? dim * sz : ty - 1);
    if (ty > 1) { const uint32_t i = ty == 3 ? p[0] << 8 | p[1] : p[0]; if (i == (ty == 3 ? 0xffffu : 0xffu)) continue; p = ppc_mem + ((cp[0xa0] + i * (cp[0xb0] & 0xff)) & RAM_MASK); }
    float c[3] = { 0, 0, 0 }; for (uint32_t k = 0; k < dim; k++, p += sz) { if (ct == 4) { const uint32_t w = be32(p); memcpy(&c[k], &w, 4); } else c[k] = sc * (ct == 0 ? p[0] : ct == 1 ? (int8_t)p[0] : ct == 2 ? p[0] << 8 | p[1] : (int16_t)(p[0] << 8 | p[1])); }
    const uint32_t m = ((lo & 1) ? v[0] & 63 : cp[0x30] & 63) * 4; if (m > 0xf4) return;
    const float x = xff(m) * c[0] + xff(m + 1) * c[1] + xff(m + 2) * c[2] + xff(m + 3), y = xff(m + 4) * c[0] + xff(m + 5) * c[1] + xff(m + 6) * c[2] + xff(m + 7), z = xff(m + 8) * c[0] + xff(m + 9) * c[1] + xff(m + 10) * c[2] + xff(m + 11);
    float X, Y; if (solid) { if (z > -0.01f) continue; X = (xff(0x1020) * x + xff(0x1021) * z) / -z; Y = (xff(0x1022) * y + xff(0x1023) * z) / -z; } else { X = xff(0x1020) * x + xff(0x1021); Y = xff(0x1022) * y + xff(0x1023); }
    if (X < l) l = X; if (X > r) r = X; if (Y > top) top = Y; good++;
    if (who == 100) {                                                       /* where on the sheet: texture coordinate 0 */
      const uint32_t nt = lo >> 11 & 3, c0 = lo >> 13 & 3, c1 = lo >> 15 & 3, tt = hi & 3, tf = A >> 22 & 7, ts = comp[tf]; if (!tt || tf > 4) return;
      if (nt == 1) at += ((A >> 9 & 1) ? 9 : 3) * comp[A >> 10 & 7]; else if (nt) at += (nt - 1) * ((A >> 9 & 1) && A >> 31 ? 3 : 1); if (c0 == 1) at += color[A >> 14 & 7]; else if (c0) at += c0 - 1; if (c1 == 1) at += color[A >> 18 & 7]; else if (c1) at += c1 - 1;
      const uint8_t *t = v + at; if (tt > 1) { const uint32_t i = tt == 3 ? t[0] << 8 | t[1] : t[0]; t = ppc_mem + ((cp[0xa4] + i * (cp[0xb4] & 0xff)) & RAM_MASK); }
      float u; if (tf == 4) { const uint32_t w = be32(t); memcpy(&u, &w, 4); } else u = (ts == 1 ? (tf ? (float)(int8_t)t[0] : (float)t[0]) : tf == 2 ? (float)(t[0] << 8 | t[1]) : (float)(int16_t)(t[0] << 8 | t[1])) / (float)(1u << (A >> 25 & 31)); if (u < u0) u0 = u; if (u > u1) u1 = u;
    }
  }
  if (!good) return;
  if (who == 100) {                                                         /* the sheet has one hero in every column */
    static const float edge[5] = { 0.145f, 0.288f, 0.437f, 0.580f, 0.727f }; const float u = (u0 + u1) / 2, x = (l + r) / 2; if (r - l > 0.6f || top < 0.4f || fabsf(x) < 0.3f || u0 < -0.01f || u1 > 1.01f) return;
    int w = 0; while (w < 5 && u > edge[w]) w++; const int side = x > 0; own[side] = w; own_seen[side] = 90; return;
  }
  if (who > 5) return; if (!hero[who].n) { hero[who].l = l; hero[who].r = r; hero[who].top = top; } else { if (l < hero[who].l) hero[who].l = l; if (r > hero[who].r) hero[who].r = r; if (top > hero[who].top) hero[who].top = top; } hero[who].n += (int)good;
}

/* ---- draws ---- */
int gxa_skip;
static void draw(const GX *g, const uint8_t *q, size_t len) {
  if (gxa_skip) return;
  static const uint8_t comp[8] = { 1, 1, 2, 2, 4, 0, 0, 0 }, color[8] = { 2, 3, 4, 2, 3, 4, 0, 0 };
  const int f = q[0] & 7; const uint32_t count = q[1] << 8 | q[2], vs = gx_vertex_size(g, f), lo = cp[0x50], hi = cp[0x60], A = cp[0x70 + f], B = cp[0x80 + f], C = cp[0x90 + f];
  if (!count || !vs) return;
  if (gxa_wide > 1.001f) flat_set(flat_kind(q, count, vs, lo, A)); else if (flat_mode) flat_set(0);
  bind_textures(); if (npeople) people_draw(q, count, vs, lo, hi, A);
  /* find the highest index used per array: Aurora uploads arrays, so it has to know how long they are */
  struct { uint8_t arr, off, wide; } ix[24]; int nx = 0; uint32_t o = 0;
  for (int k = 0; k < 9; k++) o += lo >> k & 1;
  const uint32_t t[8] = { B, B >> 9, B >> 18, B >> 27, C >> 5, C >> 14, C >> 23, 0 };
  for (int a = 0; a < 12; a++) {
    const uint32_t ty = a < 4 ? lo >> (9 + 2 * a) & 3 : hi >> (2 * (a - 4)) & 3; if (!ty) continue;
    const int nbt3 = a == 1 && (A >> 9 & 1) && A >> 31;
    if (ty > 1) { for (int n = 0; n < (nbt3 ? 3 : 1); n++) { ix[nx].arr = a; ix[nx].off = o; ix[nx++].wide = ty == 3; o += ty - 1; } continue; }
    if (a == 0) o += ((A & 1) ? 3 : 2) * comp[A >> 1 & 7];
    else if (a == 1) o += ((A >> 9 & 1) ? 9 : 3) * comp[A >> 10 & 7];
    else if (a < 4) o += color[A >> (a == 2 ? 14 : 18) & 7];
    else { const uint32_t x = a == 4 ? A >> 21 : t[a - 5]; o += ((x & 1) ? 2 : 1) * comp[x >> 1 & 7]; }
  }
  uint32_t top[12] = { 0 }; const uint8_t *v = q + 3;
  for (uint32_t n = 0; n < count; n++, v += vs) for (int k = 0; k < nx; k++) { const uint32_t i = ix[k].wide ? v[ix[k].off] << 8 | v[ix[k].off + 1] : v[ix[k].off]; if (i > top[ix[k].arr] && i != (ix[k].wide ? 0xffffu : 0xffu)) top[ix[k].arr] = i; }
  for (int k = 0; k < nx; k++) {
    const int a = ix[k].arr; if (k && ix[k - 1].arr == a) continue;
    const uint32_t base = cp[0xa0 + a] & RAM_MASK, stride = cp[0xb0 + a] & 0xff, key = base << 7 ^ stride ^ 0x80000000u; struct Max *m = &maxes[key * 2654435761u >> 19];
    if (m->key != key) { m->key = key; m->max = 0; }
    if (top[a] > m->max) m->max = top[a];
    uint32_t size = (m->max + 1) * stride + 36; if (size > RAMSIZE - base) size = RAMSIZE - base;
    if (sent[a].base == base && sent[a].size >= size) continue;
    ext(A_ARRAYBASE + a); p64((uint64_t)(uintptr_t)(ppc_mem + base)); p32(size); p8(0); sent[a].base = base; sent[a].size = size;
  }
  put(q, len);
  if (nout > 1 << 20) gxa_flush();
}

static void on_cmd(void *u, const GX *g, const uint8_t *q, size_t len) {
  (void)u; const uint8_t op = q[0];
  if (op == 0x08) {
    const uint32_t r = q[1], v = be32(q + 2); cp[r] = v;
    if ((r & 0xf0) != 0xa0) put(q, 6);
  } else if (op == 0x10) xf_write(q[3] << 8 | q[4], q + 5, (q[1] << 8 | q[2]) + 1);
  else if (op == 0x20 || op == 0x28 || op == 0x30 || op == 0x38) {          /* XF load from an indexed array */
    const uint32_t k = 12 + (op - 0x20) / 8, n = (q[3] >> 4) + 1, a = (cp[0xa0 + k] + (q[1] << 8 | q[2]) * (cp[0xb0 + k] & 0xff)) & RAM_MASK;
    if (4 * n <= RAMSIZE - a) xf_write((q[3] & 15) << 8 | q[4], ppc_mem + a, n);
  } else if (op == 0x48) { p8(0x48); memset(sent, 0, sizeof sent); }
  else if (op == 0x61) {
    const uint32_t v = be32(q + 1);
    if (v >> 24 == 0x45) { gxa_flush(); sink.sync(); }                       /* draw done: the game may reuse its buffers now */
    bp_write(v);
  } else if (op >= 0x80 && op < 0xc0) draw(g, q, len);
}
void gxa_load_state(const uint32_t *c, const uint32_t *b, const uint32_t *x) {
  memcpy(cp, c, sizeof cp); memcpy(xf, x, sizeof xf); memset(bp, 0, sizeof bp);
  for (int r = 0; r < 256; r++) if ((r & 0xf0) == 0x30 || (r >= 0x50 && r < 0xa0 && !(r & 8)) || (r & 0xf0) == 0xb0) { p8(8); p8(r); p32(cp[r]); }
  for (uint32_t r = 0; r < 256; r++) { if (r == 0x45 || r == 0x47 || r == 0x48 || r == 0x52 || r == 0x65 || r == 0xfe) bp[r] = b[r] & 0xffffff; else bp_write(r << 24 | (b[r] & 0xffffff)); }
  if (bp[0x64] && bp[0x65]) tlut_load(bp[0x65]);
  xf_changed(0, 0x680); xf_changed(0x1000, 0x58);
}
void gxa_init(GX *g, const GxaSink *s) { sink = *s; g->on_cmd = on_cmd; }
