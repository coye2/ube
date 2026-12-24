/* usage: game <disc.rvz|.iso|.ciso> [--window | --headless] [--seconds N] [--virtual] [--shot SECOND FILE.ppm]...
 * --window opens view.dll (view.cpp) for picture and input, --headless draws without a window. Prints a report:
 * stdout = the game's own debug text, stderr = one line per second, then rt_report. A crash or a hang is reported too. */
#include "runtime.h"
#include "gxa.h"
#include "view.h"
#include <math.h>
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
static struct { void (*tags)(const int *, const float *, const int *); int (*pad2)(uint32_t *, int); void (*splash)(void); void (*picture)(const uint8_t *, uint32_t, uint32_t, float); int (*idle)(void); int (*open)(const char *, uint32_t, uint32_t, int, void (*)(int, const char *)); void (*commands)(const void *, uint32_t); void (*sync)(void); void (*before_copy)(void);
  int (*frame)(uint32_t, uint32_t); int (*shot)(const char *); void (*settings)(const char *, const char *); const char *(*disc)(const char *); int (*language)(void); int (*launcher)(int (*)(const char *, char *, int)); void (*state)(int, ViewState *); void (*rumble)(int); void (*audio)(const int16_t *, uint32_t, uint32_t); uint32_t (*audio_gaps)(void); void (*pad)(uint32_t *); void (*close)(void); } view;
static int viewing; static unsigned shown; static double worst_ms, last_frame;
static struct { double at; const char *file; } shots[16]; static int nshots; static double snap = -1; static double autoplay;
static void view_log(int level, const char *t) { if (level >= 2 || (!shown && level == 1)) fprintf(stderr, "[view %d] %s\n", level, t); }
static int view_load(void) {
#ifdef VIEW_STATIC
  view.open = view_open; view.commands = view_commands; view.sync = view_sync; view.before_copy = view_before_copy; view.frame = view_frame; view.shot = view_shot; view.settings = view_settings; view.disc = view_disc; view.language = view_language; view.launcher = view_launcher; view.splash = view_splash; view.picture = view_picture; view.idle = view_idle; view.state = view_state; view.rumble = view_rumble; view.audio = view_audio; view.audio_gaps = view_audio_gaps; view.pad = view_pad; view.close = view_close; return 1;
#elif defined _WIN32
  HMODULE m = LoadLibraryA("view.dll"); if (!m) { fprintf(stderr, "view.dll does not load (error %lu)\n", GetLastError()); return 0; }
#define GET(n) if (!(view.n = (void *)GetProcAddress(m, "view_" #n))) { fprintf(stderr, "view.dll is too old\n"); return 0; }
  GET(open) GET(commands) GET(sync) GET(before_copy) GET(frame) GET(shot) GET(settings) GET(disc) GET(language) GET(launcher) GET(state) GET(rumble) GET(audio) GET(audio_gaps) GET(pad) GET(close)
  view.splash = (void *)GetProcAddress(m, "view_splash"); view.picture = (void *)GetProcAddress(m, "view_picture"); view.idle = (void *)GetProcAddress(m, "view_idle"); view.pad2 = (void *)GetProcAddress(m, "view_pad2"); view.tags = (void *)GetProcAddress(m, "view_tags"); return 1;                /* newer than the rest */
#else
  return 0;
#endif
}
/* cutscenes: dEvt_control_c::mMode is 0 = playing, 1 = talking, 2 = cutscene, 3 = forced event; the opening legend is a scene of its own */
static int event_mode(void) { return ppc_game_info ? ppc_mem[(ppc_game_info + 0x12a0 + 0x3f38 + 0xc2) & RAM_MASK] : 0; }
static double clk(void) { return rt.virtual_ms > 0 ? rt_clock() : rt_host(); }   /* reports, tests: real time, also while the game is sped up */
static int force_skip, force_fast, speed_now = 1; static unsigned skipped; static ViewState st;
static int scene(void) {
  if (rt.opening_at > 0 && hw.now - rt.opening_at < 500) return 1;
  const int m = event_mode(); if (m != 1 && m != 2) return 0;
  return rt_rel_loaded("d_a_title") ? 0 : m == 2 ? 1 : 2;               /* the title screen's flight over the island is an event too */
}
static void steer(void) {
  const int sc = scene(); view.state(sc, &st); gxa_3d = !ppc_game_hio && !ppc_camera_hook && st.wide > 1.001f;       /* no way into the game's camera */
  if (ppc_camera_hook) { cam_wide = st.wide; const float z = gxa_backdrop && st.wide > 1.001f ? st.wide : 1; gxa_zoom = cam_zoom; cam_zoom = z; gxa_corners = st.hud_edge && st.wide > 1.001f; }
  if (st.paused_ms > 0) { rt_forget(st.paused_ms); last_frame = clk(); }
  if (force_fast > 1) st.speed = force_fast;
  if (force_skip > 1 && sc == 1) { st.speed = force_skip; st.press_a = 1; }
  if (st.speed != speed_now) { speed_now = st.speed; rt_speed(speed_now); }
  if (speed_now > 1) skipped++;
  if (st.wide != ww_wide) {                               /* fapGm_HIO_c::mAspectRatio, 0.96 on a 4:3 screen: the camera and its culling follow it */
    const float f = 0.96f * st.wide; uint32_t v; memcpy(&v, &f, 4); v = __builtin_bswap32(v); if (ppc_game_hio) memcpy(ppc_mem + ((ppc_game_hio + 0xc) & RAM_MASK), &v, 4); gxa_wide = ww_wide = st.wide;
  }
  ww_hud = st.hud_edge && ww_wide > 1.001f && sc == 0 && !(ppc_menu_flag && ppc_mem[ppc_menu_flag & RAM_MASK]) ? &gxa_edge : NULL; if (!ww_hud) gxa_edge = 0;
  static uint8_t kept[0x60]; static int plain;                            /* our button pictures have their own colours: the game's tint for them becomes white */
  if (ppc_button_white && st.plain_icons != plain) { uint8_t *p = ppc_mem + (ppc_button_white & RAM_MASK); if (st.plain_icons) { memcpy(kept, p, sizeof kept); memset(p, 0xff, 0x28); memset(p + 0x38, 0xff, 0x1c); } else memcpy(p, kept, sizeof kept); plain = st.plain_icons; }
  view.rumble(hw.pad[0].motor);
}
static void steer_light(void) { skipped++; if (st.press_a) { if (shown % 12 < 3) hw.pad[0].b |= 0x100; else hw.pad[0].b &= ~0x100u; } }
static int played;                                                        /* writes magma-log.txt */
static void note_pads(double t) {                                         /* which buttons were pressed when, on both controllers */
  static uint32_t was[2]; static int on, n; if (!played || n >= 600) return; const uint32_t b[2] = { hw.pad[0].b, hw.pad[1].on ? hw.pad[1].b : 0 };
  if (hw.pad[1].on != on) { on = hw.pad[1].on; n++; fprintf(stderr, "at %.2f s: controller 2 %s\n", t / 1000, on ? "is there" : "is gone"); }
  for (int k = 0; k < 2; k++) if (b[k] != was[k]) { was[k] = b[k]; n++; fprintf(stderr, "at %.2f s: controller %d buttons %04x\n", t / 1000, k + 1, b[k]); }
}
static unsigned quiet;                                                    /* retraces since the last picture came through the graphics chip */
static void input(double t);
static void on_frame(uint32_t w, uint32_t h) {
  quiet = 0;
  const double t = clk(); if (shown && t - last_frame > worst_ms) worst_ms = t - last_frame;
  last_frame = t; shown++;
  const int left_out = gxa_skip; gxa_skip = speed_now > 1 && shown % 4 != 3;                  /* fast forward draws and shows one frame in four */
  if (!gxa_skip) for (int k = 0; k < nshots; k++) if (shots[k].file && t >= shots[k].at * 1000) { view.shot(shots[k].file); shots[k].file = NULL; snap = shots[k].at; break; }
  if (left_out) { steer_light(); return; }
  if (view.tags) { GxaTag g[2]; gxa_tags(g); const int on[2] = { g[0].on, g[1].on }; const float xy[4] = { g[0].x, g[0].y, g[1].x, g[1].y }; const int who[2] = { g[0].who, g[1].who }; view.tags(on, xy, who);
    if (snap >= 0) fprintf(stderr, "names at %.0f s: hero %d %s %.2f %.2f | hero %d %s %.2f %.2f\n", snap, who[0], on[0] ? "at" : "unseen", xy[0], xy[1], who[1], on[1] ? "at" : "unseen", xy[2], xy[3]); }
  snap = -1;
  if (!view.frame(w, h)) rt_stop("window closed");
  input(t);
}
static double two;
static void input(double t) {
  steer();
  uint32_t p[7]; view.pad(p); hw.pad[0].b = p[0]; hw.pad[0].sx = p[1]; hw.pad[0].sy = p[2]; hw.pad[0].cx = p[3]; hw.pad[0].cy = p[4]; hw.pad[0].l = p[5]; hw.pad[0].r = p[6];
  if (view.pad2) { hw.pad[1].on = view.pad2(p, hw.pad[1].motor); hw.pad[1].b = p[0]; hw.pad[1].sx = p[1]; hw.pad[1].sy = p[2]; hw.pad[1].cx = p[3]; hw.pad[1].cy = p[4]; hw.pad[1].l = p[5]; hw.pad[1].r = p[6]; }
  note_pads(t);
  if (two > 0 && t >= two * 1000) {                                       /* tests: player 2 presses Start, then A, then both walk */
    const double w = t / 1000 - two; hw.pad[1].on = 1; hw.pad[1].b = (w > 3 && w < 3.3) ? 0x1000 : (w > 7 && w < 7.3) ? 0x100 : 0; if (w > 12) { const int k = (int)(w / 3) % 4; hw.pad[1].sx = k == 0 ? 220 : k == 2 ? 36 : 128; hw.pad[1].sy = k == 1 ? 220 : k == 3 ? 36 : 128; hw.pad[0].sx = 256 - hw.pad[1].sx; }
    return;
  }
  static double world; const int walking = ppc_game_info && !memcmp(ppc_mem + ((ppc_game_info + 0x12a0 + 0x3e94) & RAM_MASK), "sea", 4) && scene() == 0 && !rt_rel_loaded("d_a_title");
  if (autoplay > 0 && walking) {                                          /* tests: 20 s of walking and looking about, then 6 s of the item menu, and so on */
    if (!world) world = t; const double w = fmod(t - world, 26000); hw.pad[0].b = 0;
    if (w < 20000) { hw.pad[0].sy = w < 9000 ? 215 : 128; hw.pad[0].sx = w > 9000 && w < 14000 ? 200 : 128; hw.pad[0].cx = w > 14000 ? 190 : 128; } else if (w < 20200 || w > 25800) hw.pad[0].b = 0x1000;
    return;
  }
  if (speed_now > 1 && st.press_a && shown % 12 < 3) hw.pad[0].b |= 0x100;                       /* turns the pages of what is said */
  if (autoplay > 0 && t >= autoplay * 1000) { const unsigned k = (unsigned)(t - autoplay * 1000), n = k / 1500; if (k % 1500 < 200) if (n % 4 || !walking) switch (n % 4) { case 0: hw.pad[0].b |= 0x1000; break; case 2: hw.pad[0].sx = 28; break; default: hw.pad[0].b |= 0x100; } }   /* tests: Start, A, left ("Yes"), A, ... */
}

/* Videos: the game decodes them straight into display memory (YUV, two pixels in four bytes) and only turns the pages. When no picture has
 * come through the graphics chip for a few retraces and what is on display changes, it is shown from there. */
static void save_bmp(const char *file, const uint8_t *px, uint32_t w, uint32_t h) {
  FILE *f = fopen(file, "wb"); if (!f) return; const uint32_t row = (w * 3 + 3) & ~3u, n = row * h; uint8_t hd[54] = { 'B', 'M' }; const uint32_t at[] = { 2, 54 + n, 10, 54, 14, 40, 18, w, 22, h, 34, n };
  for (int k = 0; k < 12; k += 2) for (int b = 0; b < 4; b++) hd[at[k] + b] = (uint8_t)(at[k + 1] >> 8 * b); hd[26] = 1; hd[28] = 24; fwrite(hd, 1, 54, f);
  static uint8_t line[3 * 1024 + 4]; for (uint32_t y = h; y--;) { for (uint32_t x = 0; x < w; x++) for (int c = 0; c < 3; c++) line[3 * x + c] = px[4 * (y * w + x) + 2 - c]; fwrite(line, 1, row, f); } fclose(f);
}
static unsigned video_frames;
/* black bars that are part of a video: how many lines at the top and at the bottom are dark. -1: all dark, says nothing */
static int video_bar(const uint8_t *s, uint32_t w, uint32_t h, uint32_t step) {
  for (uint32_t k = 0; k < h / 2; k++) for (int e = 0; e < 2; e++) { const uint8_t *p = s + (e ? h - 1 - k : k) * step; int n = 0; for (uint32_t x = 0; x < w * 2; x += 8) if (p[x] > 34 && ++n > 3) return (int)k; }
  return -1;
}
static int slow_ms;                                                       /* tests: MAGMA_SLOW=33 = a screen that takes this long for a picture */
static void slow_screen(void) { const double e = rt_host() + slow_ms; while (rt_host() < e) ; }
static void on_retrace(void) {
  static struct { uint32_t at, hash; } first[4]; static int nfirst, active; static uint32_t shown_hash; static uint8_t *rgba; static int bar = -1;
  if (!viewing || !view.picture) return;
  if (++quiet < 4) { nfirst = active = 0; bar = -1; return; }
  const uint32_t top = hw.regs[0x201c >> 2], bot = hw.regs[0x2024 >> 2], sw = hw.regs[0x2048 >> 2] >> 16, lines = hw.regs[0x2000 >> 2] >> 20 & 0x3ff, w = (sw >> 8 & 0x7f) * 16;
  const uint32_t a = ((top & 0xffffff) << (top >> 28 & 1 ? 5 : 0)) & RAM_MASK, b = ((bot & 0xffffff) << (top >> 28 & 1 ? 5 : 0)) & RAM_MASK, two = a != b, step = (sw & 0xff) * 32 / (two ? 2 : 1), h = lines * (two ? 2 : 1);
  if (w && w <= 1024 && h && h <= 640 && step >= w * 2 && a && a + step * h <= 0x01800000) {
    uint32_t hash = 0; for (uint32_t y = 0; y < h; y += 6) for (uint32_t x = (y / 6 % 8) * 4; x + 4 <= w * 2; x += 32) { uint32_t v; memcpy(&v, ppc_mem + a + y * step + x, 4); hash = (hash ^ v) * 0x01000193u + 1; }
    int k = 0; while (k < nfirst && first[k].at != a) k++;
    if (k < nfirst) active |= first[k].hash != hash; else if (nfirst < 4) { first[nfirst].at = a; first[nfirst++].hash = hash; }
    if (active) {
      /* Showing a picture can take longer than a retrace (a screen or graphics driver that runs at 30 a second). The game must get time in between, or it never decodes the next one. */
      static double ended, took; const double now = rt_host(), rest = took > 10 ? (took < 45 ? took / 3 : 15) : 0; if (now - ended < rest || (hash == shown_hash && rgba && now - ended < 100)) return;
      if (hash != shown_hash || !rgba) {
        shown_hash = hash; if (!rgba && !(rgba = malloc(1024 * 640 * 4))) return;
#define C8(v) (uint8_t)((v) < 0 ? 0 : (v) > 255 ? 255 : (v))
        for (uint32_t y = 0; y < h; y++) { const uint8_t *s = ppc_mem + a + y * step; uint8_t *d = rgba + (size_t)y * w * 4;
          for (uint32_t x = 0; x < w; x += 2, s += 4) { const int u = s[1] - 128, v = s[3] - 128, r = (409 * v + 128) >> 8, g = (100 * u + 208 * v + 128) >> 8, bl = (516 * u + 128) >> 8;
            for (int i = 0; i < 2; i++, d += 4) { const int l = (298 * (s[2 * i] - 16) + 128) >> 8; d[0] = C8(l + r); d[1] = C8(l - g); d[2] = C8(l + bl); d[3] = 255; } } }
        const int bb = video_bar(ppc_mem + a, w, h, step); if (bb >= 0 && (bar < 0 || bb < bar)) bar = bb;
        video_frames++; if (played) { static uint32_t from; static unsigned n; if (a != from && n < 200) { n++; fprintf(stderr, "at %.2f s: video from %08x (%08x), %u x %u, step %u, bytes %02x%02x%02x%02x next line %02x%02x%02x%02x\n", clk() / 1000, a, b, w, h, step, ppc_mem[a + step * 100], ppc_mem[a + step * 100 + 1], ppc_mem[a + step * 100 + 2], ppc_mem[a + step * 100 + 3], ppc_mem[a + step * 101], ppc_mem[a + step * 101 + 1], ppc_mem[a + step * 101 + 2], ppc_mem[a + step * 101 + 3]); from = a; } }
      }
      const double t = clk(); for (int i = 0; i < nshots; i++) if (shots[i].file && t >= shots[i].at * 1000) { save_bmp(shots[i].file, rgba, w, h); shots[i].file = NULL; break; }
      if (shown && t - last_frame > worst_ms) worst_ms = t - last_frame;
      last_frame = t; shown++; view.picture(rgba, w, h, bar > 0 ? (float)h / (float)(h - 2 * bar) : 1); if (slow_ms) slow_screen(); if (!view.frame(w, h)) rt_stop("window closed"); ended = rt_host(); took = ended - now; input(t); return;
    }
  }
  if (quiet % 6 == 0 && !view.idle()) rt_stop("window closed");
}

/* ---- sound ---- */
static struct { double sum; uint64_t n; int peak; uint32_t clipped; } snd;
static void on_audio(const uint8_t *be, uint32_t frames, uint32_t rate) {
  static int16_t lr[2 * 8192]; if (frames > 8192) frames = 8192;
  for (uint32_t i = 0; i < frames; i++) for (int c = 0; c < 2; c++) {
    const int v = (int16_t)(be[4 * i + 2 * (1 - c)] << 8 | be[4 * i + 2 * (1 - c) + 1]); lr[2 * i + c] = (int16_t)v;
    snd.sum += (double)v * v; snd.n++; if (abs(v) > snd.peak) snd.peak = abs(v); snd.clipped += abs(v) >= 32767;
  }
  if (viewing == 1 && speed_now == 1) view.audio(lr, frames, rate);
}

static int next_line;
static int poll(void) {
  const double t = clk();
  if (t >= next_line * 1000.0) {
    if (viewing) { fprintf(stderr, "%3d s: %u frames shown, slowest %.0f ms | ", next_line, shown, worst_ms); worst_ms = 0; }
    if (hw.snd) { fprintf(stderr, "sound %.0f peak %d clipped %u, %llu voices | ", snd.n ? sqrt(snd.sum / (double)snd.n) : 0, snd.peak, snd.clipped, (unsigned long long)(zelda_stats.voices + ax_stats.voices)); memset(&snd, 0, sizeof snd); zelda_stats.voices = ax_stats.voices = 0; }
    if (ppc_game_info) fprintf(stderr, "event %d scene %d x%d %.8s | ", event_mode(), scene(), speed_now, (const char *)ppc_mem + ((ppc_game_info + 0x12a0 + 0x3e94) & RAM_MASK));
    fprintf(stderr, "%3d s: idle %2.0f%%, %u switches, %u interrupts, %u disc reads, GX %llu bytes %u draws %u frames, %llu interpreted\n", next_line, rt.idle_ms / 10, rt.switches, rt.exceptions, hw.di_reads,
      (unsigned long long)hw.gx.stats.bytes, hw.gx.stats.draws, hw.gx.stats.xfb_copies, (unsigned long long)rt.interp_calls);
    if (played) { static unsigned at_shown; static double since; static int told; if (shown != at_shown || t - since > 60000) { at_shown = shown; since = t; } else if (t - since > 8000 && told < 3) { told++; since = t; snprintf(rt.reason, sizeof rt.reason, "not stopped, but no new picture for 8 seconds"); rt_report(stderr); } }
    rt.idle_ms = 0; next_line = (int)(t / 1000) + 1;
  }
  return 0;
}
static void finish(int code) {
  static int once; if (once++) return;
  fflush(stdout); rt_report(stderr);
  if (video_frames) fprintf(stderr, "video frames shown from display memory: %u\n", video_frames);
  if (skipped) fprintf(stderr, "cutscene frames skipped through: %u\n", skipped);
  if (hw.snd) fprintf(stderr, "sound: %llu frames, %u buffers, sources %llx, %u unknown, halted by %08x, %u early, %u gaps\n", (unsigned long long)zelda_stats.frames, hw.dma.buffers, (unsigned long long)zelda_stats.sources, zelda_stats.unknown, zelda_stats.halted, zelda_stats.early, viewing ? view.audio_gaps() : 0);
  if (ax_stats.lists) fprintf(stderr, "standard sound program: %llu lists, %u with an unknown command (last %x), sample formats %x, resamplers %x\n", (unsigned long long)ax_stats.lists, ax_stats.unknown, ax_stats.last_unknown, ax_stats.formats, ax_stats.sources);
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
static void full_power(void) {                                             /* this program's own share: Windows neither slows it down nor lets its waits run long; no setting of the PC is changed */
  UINT (WINAPI *ms)(UINT) = NULL; HMODULE mm = LoadLibraryA("winmm.dll"); if (mm) ms = (void *)GetProcAddress(mm, "timeBeginPeriod"); if (ms) ms(1);
  SetPriorityClass(GetCurrentProcess(), ABOVE_NORMAL_PRIORITY_CLASS); struct { ULONG Version, ControlMask, StateMask; } t = { 1, 1 | 4, 0 };       /* neither "efficiency mode" nor ignored timers */
  BOOL (WINAPI *set)(HANDLE, int, LPVOID, DWORD) = (void *)GetProcAddress(GetModuleHandleA("kernel32.dll"), "SetProcessInformation"); if (set) set(GetCurrentProcess(), 4 /* ProcessPowerThrottling */, &t, sizeof t);
}
static void guards(void) { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX); SetUnhandledExceptionFilter(crashed); if (grace_s) CreateThread(NULL, 0, watchdog, NULL, 0, NULL); }
#else
static void on_signal(int s) { snprintf(rt.reason, sizeof rt.reason, s == SIGALRM ? "HANG: guest code stopped polling" : "CRASH signal %d", s); finish(s == SIGALRM ? 3 : 4); }
static void guards(void) { signal(SIGSEGV, on_signal); signal(SIGILL, on_signal); signal(SIGFPE, on_signal); signal(SIGALRM, on_signal); if (grace_s) alarm(grace_s); }
#endif
static void done(void) {
  fflush(stdout); fflush(stderr);
#ifdef _WIN32
  if (viewing) TerminateProcess(GetCurrentProcess(), 0);   /* skip the DLLs' exit code: Dawn stops on an assertion when its device goes away */
#endif
}
static int check_disc(const char *path, char *msg, int n) {
  char err[256]; Disc *d = disc_open(path, err, sizeof err); if (!d) { snprintf(msg, n, "That file can't be used: %s", err); return 0; }
  char id[7] = ""; disc_read(d, 0, 6, (uint8_t *)id); disc_close(d);
  if (ppc_game_id[0] && strcmp(id, ppc_game_id)) { snprintf(msg, n, "This is a different disc (%.6s). This copy was built from %s; to use the other one, run the setup script with it.", id, ppc_game_id); return 0; }
  snprintf(msg, n, "Disc image found."); return 1;
}
int main(int argc, char **argv) {
  const char *path = NULL, *card = NULL, *settings = NULL, *folder = NULL, *seen = NULL, *who = NULL; int sound = 1, menu = 0; uint32_t win_w = 1280, win_h = 0; char err[256]; uint32_t entry;
  for (int k = 1; k < argc; k++) {
    if (!strcmp(argv[k], "--seconds") && k + 1 < argc) rt.limit_ms = atof(argv[++k]) * 1000;
    else if (!strcmp(argv[k], "--virtual")) rt.virtual_ms = 0.01;
    else if (!strcmp(argv[k], "--window")) viewing = 1;
    else if (!strcmp(argv[k], "--headless")) viewing = 2;
    else if (!strcmp(argv[k], "--shot") && k + 2 < argc && nshots < 16) { shots[nshots].at = atof(argv[k + 1]); shots[nshots++].file = argv[k + 2]; k += 2; }
    else if (!strcmp(argv[k], "--card") && k + 1 < argc) card = argv[++k];
    else if (!strcmp(argv[k], "--seen") && k + 1 < argc) seen = argv[++k];
    else if (!strcmp(argv[k], "--people") && k + 1 < argc) who = argv[++k];
    else if (!strcmp(argv[k], "--two") && k + 1 < argc) two = atof(argv[++k]);
    else if (!strcmp(argv[k], "--no-sound")) sound = 0;
    else if (!strcmp(argv[k], "--settings") && k + 1 < argc) settings = argv[++k];
    else if (!strcmp(argv[k], "--folder") && k + 1 < argc) folder = argv[++k];
    else if (!strcmp(argv[k], "--size") && k + 1 < argc) sscanf(argv[++k], "%ux%u", &win_w, &win_h);
    else if (!strcmp(argv[k], "--menu")) menu = 1;
    else if (!strcmp(argv[k], "--fast") && k + 1 < argc) force_fast = atoi(argv[++k]);
    else if (!strcmp(argv[k], "--skip") && k + 1 < argc) force_skip = atoi(argv[++k]);
    else if (!strcmp(argv[k], "--autoplay") && k + 1 < argc) autoplay = atof(argv[++k]);
    else path = argv[k];
  }
  if (!win_h) win_h = viewing == 2 ? 960 : 720;
  if (getenv("MAGMA_SLOW")) slow_ms = atoi(getenv("MAGMA_SLOW"));
  if (menu && folder && viewing == 1) {                                   /* a game started by hand: what happened goes in a file beside the settings, the one before is kept; nothing is sent anywhere */
    char now[600], old[600]; snprintf(now, sizeof now, "%s/magma-log.txt", folder); snprintf(old, sizeof old, "%s/magma-log-before.txt", folder); remove(old); rename(now, old);
    if (freopen(now, "w", stderr)) { setvbuf(stderr, NULL, _IONBF, 0); played = 1; }
  }
  if (viewing) {
    if (!view_load()) { fprintf(stderr, "no picture: running without it\n"); viewing = 0; }
    else { view.settings(settings, folder); path = view.disc(path); hw_language = view.language(); if (!*path) path = NULL; }
    if (viewing && !view.open(!strncmp(ppc_game_id, "GU6", 3) ? "Magma" : "Nagi", win_w, win_h, viewing == 2, view_log)) { fprintf(stderr, "no picture: running without it\n"); viewing = 0; }
    if (viewing == 1 && view.splash) view.splash();
    if (viewing == 1 && menu) { if (!view.launcher(check_disc)) { view.close(); done(); return 0; } path = view.disc(NULL); hw_language = view.language(); }
  }
  if (!path) { fprintf(stderr, "usage: %s <disc.rvz|.iso|.ciso> [--seconds N] [--virtual]\n", argv[0]); return 2; }
  Disc *d = disc_open(path, err, sizeof err);
  if (!d) { fprintf(stderr, "%s\n", err); return 1; }
  sound_info.zelda = !ppc_game_id[0] || !strncmp(ppc_game_id, "GZL", 3) || !strcmp(ppc_game_id, "D44J01");
  rt_projections(!sound_info.zelda); rt_init(); hw_init(d); hw.on_console = console; hw.on_di = on_di; hw.on_retrace = on_retrace; rt.on_poll = poll;
  hw.snd = sound; hw.on_audio = on_audio; if (card) card_open(card, ((uint64_t)time(NULL) - 946684800u) * 40500000u);
  if (!rt_boot(d, &entry, err, sizeof err)) { fprintf(stderr, "%s\n", err); return 1; }
  if (rt.limit_ms > 0) grace_s = (unsigned)(rt.limit_ms / 1000) + 15;
  guards();
#ifdef _WIN32
  if (viewing == 1) full_power();
#endif
  if (viewing) {
    { const GxaSink s = { view.commands, view.sync, view.before_copy, on_frame }; gxa_init(&hw.gx, &s); if (seen) gxa_seen(seen); if (who) fprintf(stderr, "pictures of heroes known: %d\n", gxa_people(who)); }
  }
  rt_run(entry); hw.gx.on_cmd = NULL; if (viewing) view.close();
  finish(0); done();
  return 0;
}
