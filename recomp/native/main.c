/* usage: game <disc.rvz|.iso|.ciso> [--seconds N] [--virtual]   Boots the game without a window yet and prints a report:
 * stdout = the game's own debug text, stderr = one line per second, then rt_report. A crash or a hang is reported too. */
#include "runtime.h"
#include <stdlib.h>
#ifdef _WIN32
#include <windows.h>
#else
#include <signal.h>
#include <unistd.h>
#endif
static void console(char ch) { if (ch == '\r') ch = '\n'; fputc(ch, stdout); }
static struct { uint32_t cmd, len, mar; uint64_t off; } di[24]; static unsigned ndi;
static void on_di(uint32_t cmd, uint64_t off, uint32_t len, uint32_t mar) { const unsigned k = ndi++ % 24; di[k].cmd = cmd; di[k].off = off; di[k].len = len; di[k].mar = mar; }
static int next_line;
static int poll(void) {
  const double t = rt_clock();
  if (t >= next_line * 1000.0) {
    fprintf(stderr, "%3d s: %u switches, %u interrupts, %u disc reads, GX %llu bytes %u draws %u frames, %llu interpreted\n", next_line, rt.switches, rt.exceptions, hw.di_reads,
      (unsigned long long)hw.gx.stats.bytes, hw.gx.stats.draws, hw.gx.stats.xfb_copies, (unsigned long long)rt.interp_calls);
    next_line = (int)(t / 1000) + 1;
  }
  return 0;
}
static void finish(int code) {
  static int once; if (once++) return;
  fflush(stdout); rt_report(stderr);
  fprintf(stderr, "last disc commands:\n");
  for (unsigned k = ndi > 24 ? ndi - 24 : 0; k < ndi; k++) fprintf(stderr, "  %08x offset %llx length %x -> %08x\n", di[k % 24].cmd, (unsigned long long)di[k % 24].off, di[k % 24].len, di[k % 24].mar);
  fflush(stderr); if (code) _exit(code);
}
static unsigned grace_s;                              /* seconds after which a run without a stop counts as hung */
#ifdef _WIN32
static LONG WINAPI crashed(EXCEPTION_POINTERS *e) {
  const EXCEPTION_RECORD *x = e->ExceptionRecord; char at[96]; rt_where(x->ExceptionAddress, at, sizeof at);
  const unsigned long long kind = x->NumberParameters > 1 ? x->ExceptionInformation[0] : 9;
  snprintf(rt.reason, sizeof rt.reason, "CRASH %08lx in %s, %s %llx", x->ExceptionCode, at, kind == 0 ? "reading" : kind == 1 ? "writing" : kind == 8 ? "executing" : "?", x->NumberParameters > 1 ? (unsigned long long)x->ExceptionInformation[1] : 0ull);
  fprintf(stderr, "host call stack:\n");
  CONTEXT c = *e->ContextRecord; const DWORD64 image = (DWORD64)GetModuleHandle(NULL);
  for (int k = 0; k < 40 && c.Rip; k++) {
    DWORD64 base = 0, est; void *hd; PRUNTIME_FUNCTION f = RtlLookupFunctionEntry(c.Rip, &base, NULL);
    if (base == image) { rt_where((void *)c.Rip, at, sizeof at); fprintf(stderr, "  %s\n", at); } else fprintf(stderr, "  %p\n", (void *)c.Rip);
    if (f) RtlVirtualUnwind(UNW_FLAG_NHANDLER, base, c.Rip, f, &c, &hd, &est, NULL); else { if (IsBadReadPtr((void *)c.Rsp, 8)) break; c.Rip = *(DWORD64 *)c.Rsp; c.Rsp += 8; }
  }
  fflush(stderr); finish(4); return EXCEPTION_EXECUTE_HANDLER;
}
static DWORD WINAPI watchdog(LPVOID p) { (void)p; Sleep(grace_s * 1000); snprintf(rt.reason, sizeof rt.reason, "HANG: guest code stopped polling (generated code spinning without a backward branch?)"); finish(3); return 0; }
static void guards(void) { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX); SetUnhandledExceptionFilter(crashed); if (grace_s) CreateThread(NULL, 0, watchdog, NULL, 0, NULL); }
#else
static void on_signal(int s) { snprintf(rt.reason, sizeof rt.reason, s == SIGALRM ? "HANG: guest code stopped polling" : "CRASH signal %d", s); finish(s == SIGALRM ? 3 : 4); }
static void guards(void) { signal(SIGSEGV, on_signal); signal(SIGILL, on_signal); signal(SIGFPE, on_signal); signal(SIGALRM, on_signal); if (grace_s) alarm(grace_s); }
#endif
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
  rt_init(); hw_init(d); hw.on_console = console; hw.on_di = on_di; rt.on_poll = poll;
  if (!rt_boot(d, &entry, err, sizeof err)) { fprintf(stderr, "%s\n", err); return 1; }
  if (rt.limit_ms > 0) grace_s = (unsigned)(rt.limit_ms / 1000) + 15;
  guards(); rt_run(entry); finish(0);
  return 0;
}
