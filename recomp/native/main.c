/* usage: game <disc.rvz|.iso|.ciso> [--window | --headless] [--seconds N] [--virtual] [--shot SECOND FILE.ppm]...
 * --window opens view.dll (view.cpp) for picture and input, --headless draws without a window. Prints a report:
 * stdout = the game's own debug text, stderr = one line per second, then rt_report. A crash or a hang is reported too. */
#include "runtime.h"
#include "gxa.h"
#include "view.h"
#include <stdlib.h>
#include <time.h>
#ifdef _WIN32
#include <windows.h>
#else
#include <signal.h>
#include <unistd.h>
#endif
static void console(char ch) { if (ch == '\r') ch = '\n'; fputc(ch, stdout); }
static struct { uint32_t cmd, len, mar; uint64_t off; } di[24]; static unsigned ndi;
static void on_di(uint32_t cmd, uint64_t off, uint32_t len, uint32_t mar) { const unsigned k = ndi++ % 24; di[k].cmd = cmd; di[k].off = off; di[k].len = len; di[k].mar = mar; }

/* ---- picture and input ---- */
static struct { int (*open)(const char *, uint32_t, uint32_t, int, void (*)(int, const char *)); void (*commands)(const void *, uint32_t); void (*sync)(void); void (*before_copy)(void);
  int (*frame)(uint32_t, uint32_t); int (*shot)(const char *); int (*textures)(const char *); void (*audio)(const int16_t *, uint32_t, uint32_t); uint32_t (*audio_gaps)(void); void (*pad)(uint32_t *); void (*close)(void); } view;
static int viewing; static unsigned shown; static double worst_ms, last_frame;
static struct { double at; const char *file; } shots[16]; static int nshots; static double autoplay; static const char *textures;
static void view_log(int level, const char *t) { if (level >= 2 || (!shown && level == 1)) fprintf(stderr, "[view %d] %s\n", level, t); }
static int view_load(void) {
#ifdef VIEW_STATIC
  view.open = view_open; view.commands = view_commands; view.sync = view_sync; view.before_copy = view_before_copy; view.frame = view_frame; view.shot = view_shot; view.textures = view_textures; view.audio = view_audio; view.audio_gaps = view_audio_gaps; view.pad = view_pad; view.close = view_close; return 1;
#elif defined _WIN32
  HMODULE m = LoadLibraryA("view.dll"); if (!m) { fprintf(stderr, "view.dll does not load (error %lu)\n", GetLastError()); return 0; }
#define GET(n) if (!(view.n = (void *)GetProcAddress(m, "view_" #n))) { fprintf(stderr, "view.dll is too old\n"); return 0; }
  GET(open) GET(commands) GET(sync) GET(before_copy) GET(frame) GET(shot) GET(textures) GET(audio) GET(audio_gaps) GET(pad) GET(close) return 1;
#else
  return 0;
#endif
}
static void on_frame(uint32_t w, uint32_t h) {
  const double t = rt_clock(); if (shown && t - last_frame > worst_ms) worst_ms = t - last_frame;
  last_frame = t; shown++;
  for (int k = 0; k < nshots; k++) if (shots[k].file && t >= shots[k].at * 1000) { view.shot(shots[k].file); shots[k].file = NULL; break; }
  if (!view.frame(w, h)) rt_stop("window closed");
  uint32_t p[7]; view.pad(p); hw.pad.b = p[0]; hw.pad.sx = p[1]; hw.pad.sy = p[2]; hw.pad.cx = p[3]; hw.pad.cy = p[4]; hw.pad.l = p[5]; hw.pad.r = p[6];
  if (autoplay > 0 && t >= autoplay * 1000) { const unsigned k = (unsigned)(t - autoplay * 1000), n = k / 1500; if (k % 1500 < 200) switch (n % 4) { case 0: hw.pad.b |= 0x1000; break; case 2: hw.pad.sx = 28; break; default: hw.pad.b |= 0x100; } }   /* tests: Start, A, left ("Yes"), A, ... */
}

/* ---- sound ---- */
static struct { double sum; uint64_t n; int peak; uint32_t clipped; } snd;
static void on_audio(const uint8_t *be, uint32_t frames, uint32_t rate) {
  static int16_t lr[2 * 8192]; if (frames > 8192) frames = 8192;
  for (uint32_t i = 0; i < frames; i++) for (int c = 0; c < 2; c++) {
    const int v = (int16_t)(be[4 * i + 2 * (1 - c)] << 8 | be[4 * i + 2 * (1 - c) + 1]); lr[2 * i + c] = (int16_t)v;
    snd.sum += (double)v * v; snd.n++; if (abs(v) > snd.peak) snd.peak = abs(v); snd.clipped += abs(v) >= 32767;
  }
  if (viewing == 1) view.audio(lr, frames, rate);
}

/* dEvt_control_c::mMode: 0 = playing, 1 = talking, 2 = cutscene, 3 = forced event */
static int event_mode(void) { return ppc_game_info ? ppc_mem[(ppc_game_info + 0x12a0 + 0x3f38 + 0xc2) & RAM_MASK] : 0; }
static int next_line;
static int poll(void) {
  const double t = rt_clock();
  if (t >= next_line * 1000.0) {
    if (viewing) { fprintf(stderr, "%3d s: %u frames shown, slowest %.0f ms | ", next_line, shown, worst_ms); worst_ms = 0; }
    if (hw.snd) { fprintf(stderr, "sound %.0f peak %d clipped %u, %llu voices | ", snd.n ? sqrt(snd.sum / (double)snd.n) : 0, snd.peak, snd.clipped, (unsigned long long)zelda_stats.voices); memset(&snd, 0, sizeof snd); zelda_stats.voices = 0; }
    if (ppc_game_info) fprintf(stderr, "event %d | ", event_mode());
    fprintf(stderr, "%3d s: %u switches, %u interrupts, %u disc reads, GX %llu bytes %u draws %u frames, %llu interpreted\n", next_line, rt.switches, rt.exceptions, hw.di_reads,
      (unsigned long long)hw.gx.stats.bytes, hw.gx.stats.draws, hw.gx.stats.xfb_copies, (unsigned long long)rt.interp_calls);
    next_line = (int)(t / 1000) + 1;
  }
  return 0;
}
static void finish(int code) {
  static int once; if (once++) return;
  fflush(stdout); rt_report(stderr);
  if (hw.snd) fprintf(stderr, "sound: %llu frames, %u buffers, sources %llx, %u unknown, halted by %08x, %u early, %u gaps\n", (unsigned long long)zelda_stats.frames, hw.dma.buffers, (unsigned long long)zelda_stats.sources, zelda_stats.unknown, zelda_stats.halted, zelda_stats.early, viewing ? view.audio_gaps() : 0);
  if (card_stats.on) fprintf(stderr, "memory card: %u pages read, %u written, %u sectors erased, %u file errors\n", card_stats.reads, card_stats.writes, card_stats.erases, card_stats.failed);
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
  const char *path = NULL, *card = NULL; int sound = 1; char err[256]; uint32_t entry;
  for (int k = 1; k < argc; k++) {
    if (!strcmp(argv[k], "--seconds") && k + 1 < argc) rt.limit_ms = atof(argv[++k]) * 1000;
    else if (!strcmp(argv[k], "--virtual")) rt.virtual_ms = 0.01;
    else if (!strcmp(argv[k], "--window")) viewing = 1;
    else if (!strcmp(argv[k], "--headless")) viewing = 2;
    else if (!strcmp(argv[k], "--shot") && k + 2 < argc && nshots < 16) { shots[nshots].at = atof(argv[k + 1]); shots[nshots++].file = argv[k + 2]; k += 2; }
    else if (!strcmp(argv[k], "--card") && k + 1 < argc) card = argv[++k];
    else if (!strcmp(argv[k], "--no-sound")) sound = 0;
    else if (!strcmp(argv[k], "--textures") && k + 1 < argc) textures = argv[++k];
    else if (!strcmp(argv[k], "--autoplay") && k + 1 < argc) autoplay = atof(argv[++k]);
    else path = argv[k];
  }
  if (!path) { fprintf(stderr, "usage: %s <disc.rvz|.iso|.ciso> [--seconds N] [--virtual]\n", argv[0]); return 2; }
  Disc *d = disc_open(path, err, sizeof err);
  if (!d) { fprintf(stderr, "%s\n", err); return 1; }
  rt_init(); hw_init(d); hw.on_console = console; hw.on_di = on_di; rt.on_poll = poll;
  hw.snd = sound; hw.on_audio = on_audio; if (card) card_open(card, ((uint64_t)time(NULL) - 946684800u) * 40500000u);
  if (!rt_boot(d, &entry, err, sizeof err)) { fprintf(stderr, "%s\n", err); return 1; }
  if (rt.limit_ms > 0) grace_s = (unsigned)(rt.limit_ms / 1000) + 15;
  guards();
  if (viewing) {
    if (!view_load() || !view.open("Nagi", 1280, 960, viewing == 2, view_log)) { fprintf(stderr, "no picture: running without it\n"); viewing = 0; }
    else { const GxaSink s = { view.commands, view.sync, view.before_copy, on_frame }; gxa_init(&hw.gx, &s); if (textures) fprintf(stderr, "HD textures: %d files\n", view.textures(textures)); }
  }
  rt_run(entry); hw.gx.on_cmd = NULL; if (viewing) view.close();
  finish(0);
#ifdef _WIN32
  if (viewing) TerminateProcess(GetCurrentProcess(), 0);   /* skip the DLLs' exit code: Dawn stops on an assertion when its device goes away */
#endif
  return 0;
}
