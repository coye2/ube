#include "view.h"
#include <aurora/aurora.h>
#include <aurora/event.h>
#include <dolphin/gx.h>
#include <dolphin/gx/GXAurora.h>
#include <dolphin/vi.h>
#include <chrono>
#include <cstdio>
#include <string>
#include <thread>
#include <vector>
static void (*s_log)(int, const char *);
static bool s_open, s_frame, s_closed;
static uint32_t s_w, s_h;
static AuroraReadbackStream s_stream; static std::string s_shot; static uint64_t s_key;
struct Pending { std::string path; uint32_t w, h; uint64_t key; }; static std::vector<Pending> s_pending;
static void log_cb(AuroraLogLevel level, const char *module, const char *message, unsigned int) { if (s_log) { std::string t = std::string(module) + ": " + message; s_log((int)level, t.c_str()); } }

static bool events() {
  for (const AuroraEvent *e = aurora_update(); e && e->type != AURORA_NONE; ++e) if (e->type == AURORA_EXIT) s_closed = true;
  return !s_closed;
}
static bool begin() {
  for (int k = 0; !(s_frame = aurora_begin_frame()); k++) { if (!events() || k > 200000) return false; }
  return true;
}
static void size(uint32_t w, uint32_t h) {
  if (w == s_w && h == s_h) return;
  s_w = w; s_h = h;
  GXRenderModeObj m = GXNtsc480IntDf; m.fbWidth = (u16)w; m.efbHeight = (u16)h; m.xfbHeight = (u16)h; VIConfigure(&m);
}
static void collect() {
  for (size_t k = 0; k < s_pending.size();) {
    Pending &p = s_pending[k]; std::vector<uint8_t> px((size_t)p.w * p.h * 4); AuroraReadbackDest d{p.key, px.data(), (u32)px.size(), GX_FALSE};
    if (!AuroraReadbackGet(s_stream, &d, 1) || !d.found) { ++k; continue; }
    if (FILE *f = std::fopen(p.path.c_str(), "wb")) { std::fprintf(f, "P6\n%u %u\n255\n", p.w, p.h); for (size_t i = 0; i < px.size(); i += 4) std::fwrite(&px[i], 1, 3, f); std::fclose(f); }
    s_pending.erase(s_pending.begin() + k);
  }
}
extern "C" {
int view_open(const char *title, uint32_t w, uint32_t h, int headless, void (*log)(int, const char *)) {
  s_log = log; static char arg0[] = "game"; static char *argv[] = {arg0, nullptr};
  AuroraConfig c{}; c.appName = title; c.logCallback = log_cb; c.logLevel = LOG_INFO; c.emulateXfb = true; c.gxProcessingMode = GX_PROCESSING_DRAIN;
  c.windowWidth = w; c.windowHeight = h; c.windowPosX = c.windowPosY = -1; c.vsync = false; c.allowCpuAdapter = headless != 0;
  if (headless) { c.surface.type = AURORA_SURFACE_HEADLESS; c.surface.width = w; c.surface.height = h; }
  aurora_initialize(1, argv, &c); s_open = true; size(640, 480);
  s_stream = AuroraReadbackCreateStream();
  if (!events() || !begin()) return 0;
  if (headless) { const uint8_t wait[] = {0x50, 0, 0x42, 1}; GXCallDisplayList(wait, sizeof wait); }   /* tests: draws wait for their shaders */
  return 1;
}
void view_commands(const void *data, uint32_t n) { if (s_frame) GXCallDisplayList(data, n); }
void view_sync(void) { if (s_frame) AuroraGXSync(); }
int view_shot(const char *path) { s_shot = path; return 1; }
int view_frame(uint32_t w, uint32_t h) {
  if (!s_open || s_closed) return 0;
  if (s_frame) aurora_end_frame();
  s_frame = false; collect(); size(w, h);
  return events() && begin();
}
/* called by the translator just before the picture is copied out and cleared */
VIEW_API void view_before_copy(void) {
  if (s_shot.empty() || !s_frame) return;
  AuroraGXSync(); uint32_t w = 0, h = 0; if (AuroraReadbackCaptureColor(s_stream, ++s_key, &w, &h)) s_pending.push_back({s_shot, w, h, s_key});
  s_shot.clear();
}
void view_close(void) {
  for (int k = 0; k < 600 && s_open && !s_closed && !s_pending.empty(); k++) { if (!view_frame(s_w, s_h)) break; std::this_thread::sleep_for(std::chrono::milliseconds(5)); }   /* let screenshots arrive */
  if (s_open) { if (s_frame) aurora_end_frame(); s_open = false; aurora_shutdown(); } }
}
