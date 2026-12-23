/* Draws one captured frame offline: fifoplay <ram.bin> <gxstate.bin> <fifo.bin> <out.ppm> [scale] */
#include "gxa.h"
#include "view.h"
#include <stdlib.h>
uint8_t *ppc_mem; CPU cpu;
static void *load(const char *p, size_t *n) { FILE *f = fopen(p, "rb"); if (!f) { perror(p); exit(1); } fseek(f, 0, SEEK_END); *n = (size_t)ftell(f); rewind(f); void *b = calloc(1, *n + 64); if (fread(b, 1, *n, f) != *n) exit(1); fclose(f); return b; }
static int frames; static const char *out;
static void frame(uint32_t w, uint32_t h) { if (++frames == 2) view_shot(out); view_frame(w, h); }
static void logger(int l, const char *t) { if (l >= 2 || getenv("V")) fprintf(stderr, "[%d] %s\n", l, t); }
int main(int c, char **v) {
  if (c < 5) return 2;
  size_t n, ns, nf; uint8_t *r = load(v[1], &n), *f; uint32_t *s = load(v[2], &ns); f = load(v[3], &nf); out = v[4]; const int k = c > 5 ? atoi(v[5]) : 1;
  ppc_mem = calloc(1, RAM_MASK + 65); memcpy(ppc_mem, r, n < RAM_MASK + 1u ? n : RAM_MASK + 1u);
  if (!view_open("fifoplay", 640 * k, 480 * k, 1, logger)) { fprintf(stderr, "no renderer\n"); return 1; }
  static GX g; g.need = 1; const GxaSink sink = { view_commands, view_sync, view_before_copy, frame }; gxa_init(&g, &sink);
  for (int i = 0; i < 6; i++) {                                            /* a few times over: pipelines compile in the background */
    memcpy(g.cp, s, 1024); gxa_load_state(s, s + 256, s + 512); const int before = frames;
    for (size_t j = 0; j < nf; j++) gx_push(&g, 1, f[j]);
    if (frames == before) { gxa_flush(); view_before_copy(); frame(640, 480); }
    if (i == 0) fprintf(stderr, "%u draws, %llu vertices, %u copies to screen, %u unknown\n", g.stats.draws, (unsigned long long)g.stats.vertices, g.stats.xfb_copies, g.stats.bad);
    if (i > 0 && i < 5) { view_shot(out); }
  }
  view_close(); return 0;
}
