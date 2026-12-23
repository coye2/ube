/* usage: game <disc.rvz|.iso|.ciso> [--seconds N] [--virtual]   Boots the game without a window yet and prints a report. */
#include "runtime.h"
#include <stdlib.h>
static void console(char ch) { if (ch == '\r') ch = '\n'; fputc(ch, stdout); }
int main(int argc, char **argv) {
  const char *path = NULL; char err[256]; uint32_t entry;
  for (int k = 1; k < argc; k++) {
    if (!strcmp(argv[k], "--seconds") && k + 1 < argc) rt.limit_ms = atof(argv[++k]) * 1000;
    else if (!strcmp(argv[k], "--virtual")) rt.virtual_ms = 0.01;
    else path = argv[k];
  }
  if (!path) { fprintf(stderr, "usage: %s <disc.rvz|.iso|.ciso> [--seconds N] [--virtual]\n", argv[0]); return 2; }
  Disc *d = disc_open(path, err, sizeof err);
  if (!d) { fprintf(stderr, "%s\n", err); return 1; }
  rt_init(); hw_init(d); hw.on_console = console;
  if (!rt_boot(d, &entry, err, sizeof err)) { fprintf(stderr, "%s\n", err); return 1; }
  rt_run(entry);
  fflush(stdout); rt_report(stderr);
  return 0;
}
