#ifndef _WIN32
#define _FILE_OFFSET_BITS 64
#define _POSIX_C_SOURCE 200809L
#endif
#include "runtime.h"
#include "rvz.h"
#include <stdlib.h>
#ifdef _WIN32
#include <windows.h>
#endif
#ifdef _WIN32
#define SEEK64(f, o, w) _fseeki64(f, (long long)(o), w)
#else
#define SEEK64(f, o, w) fseeko(f, (off_t)(o), w)
#endif
struct Disc { FILE *f; Rvz *rvz; uint32_t bs; int32_t *index; uint32_t blocks; };

static void raw(Disc *d, uint64_t off, uint32_t len, uint8_t *dst) {
  size_t got = 0;
  if (!SEEK64(d->f, off, SEEK_SET)) got = fread(dst, 1, len, d->f);
  if (got < len) memset(dst + got, 0, len - got);
}
/* file names: UTF-8 (the file dialog) or the system's code page (the command line) */
static FILE *open_any(const char *path) {
#ifdef _WIN32
  wchar_t w[1024]; if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, w, 1024)) { FILE *f = _wfopen(w, L"rb"); if (f) return f; }
#endif
  return fopen(path, "rb");
}
void disc_close(Disc *d) { if (d) { fclose(d->f); free(d->index); free(d); } }   /* an .rvz's small tables stay allocated */
Disc *disc_open(const char *path, char *err, size_t errn) {
  static uint8_t h[0x8000];
  Disc *d = calloc(1, sizeof *d);
  if (!(d->f = open_any(path))) { snprintf(err, errn, "cannot open %s", path); free(d); return NULL; }
  raw(d, 0, sizeof h, h);
  const char *bad = !memcmp(h, "WIA\1", 4) ? "WIA" : !memcmp(h, "\1\xc0\x0b\xb1", 4) ? "GCZ" : !memcmp(h, "WBFS", 4) ? "WBFS"
    : !memcmp(h, "7z\xbc\xaf", 4) ? "7z" : !memcmp(h, "PK\3\4", 4) ? "zip" : NULL;
  if (bad) { snprintf(err, errn, "%s images are not supported yet: convert it to .rvz or .iso (Dolphin: right-click the game > Convert File)", bad); goto fail; }
  if (!memcmp(h, "RVZ\1", 4)) { if (!(d->rvz = rvz_open(d->f, err, errn))) goto fail; }
  else if (!memcmp(h, "CISO", 4)) {
    d->bs = h[4] | h[5] << 8 | h[6] << 16 | (uint32_t)h[7] << 24; d->blocks = 0x8000 - 8;
    if (!d->bs) { snprintf(err, errn, "damaged .ciso header"); goto fail; }
    d->index = malloc(d->blocks * sizeof *d->index);
    int32_t n = 0; for (uint32_t k = 0; k < d->blocks; k++) d->index[k] = h[8 + k] ? n++ : -1;
  }
  uint8_t m[4]; disc_read(d, 0x1c, 4, m);
  if (memcmp(m, "\xc2\x33\x9f\x3d", 4)) { snprintf(err, errn, "%s is not a GameCube disc image", path); goto fail; }
  return d;
fail:
  fclose(d->f); free(d->index); free(d); return NULL;
}
int (*disc_extra)(uint64_t off, uint32_t len, uint8_t *dst);                 /* files that are not on the disc: heroes.c */
void disc_read(Disc *d, uint64_t off, uint32_t len, uint8_t *dst) {
  if (off >= 0x60000000u && disc_extra && disc_extra(off, len, dst)) return;
  if (d->rvz) { rvz_read(d->rvz, off, len, dst); return; }
  if (!d->bs) { raw(d, off, len, dst); return; }
  while (len) {
    uint64_t blk = off / d->bs; uint32_t o = (uint32_t)(off % d->bs), l = d->bs - o < len ? d->bs - o : len;
    if (blk < d->blocks && d->index[blk] >= 0) raw(d, 0x8000 + (uint64_t)d->index[blk] * d->bs + o, l, dst); else memset(dst, 0, l);
    off += l; dst += l; len -= l;
  }
}
