#include "view.h"
#include <aurora/aurora.h>
#include <aurora/event.h>
#include <dolphin/gx.h>
#include <aurora/texture.hpp>
#include <dolphin/gx/GXAurora.h>
#include <dolphin/vi.h>
#include <SDL3/SDL_audio.h>
#include <SDL3/SDL_gamepad.h>
#include <SDL3/SDL_init.h>
#include <SDL3/SDL_keyboard.h>
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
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
    FILE *f = std::fopen(p.path.c_str(), "wb");
    if (f && p.path.size() > 4 && p.path.compare(p.path.size() - 4, 4, ".bmp") == 0) {
      const uint32_t row = (p.w * 3 + 3) & ~3u, n = row * p.h; uint8_t h[54] = {'B', 'M'}; const auto le = [&](int o, uint32_t v) { for (int i = 0; i < 4; i++) h[o + i] = (uint8_t)(v >> (8 * i)); };
      le(2, 54 + n); le(10, 54); le(14, 40); le(18, p.w); le(22, p.h); h[26] = 1; h[28] = 24; le(34, n); std::fwrite(h, 1, 54, f);
      std::vector<uint8_t> line(row); for (uint32_t y = p.h; y--;) { for (uint32_t x = 0; x < p.w; x++) for (int c = 0; c < 3; c++) line[3 * x + c] = px[4 * ((size_t)y * p.w + x) + 2 - c]; std::fwrite(line.data(), 1, row, f); }
      std::fclose(f);
    } else if (f) { std::fprintf(f, "P6\n%u %u\n255\n", p.w, p.h); for (size_t i = 0; i < px.size(); i += 4) std::fwrite(&px[i], 1, 3, f); std::fclose(f); }
    s_pending.erase(s_pending.begin() + k);
  }
}
namespace aurora::gfx { void shutdown_pipeline_cache(); namespace render_worker { void synchronize(); } }
extern "C" {
int view_open(const char *title, uint32_t w, uint32_t h, int headless, void (*log)(int, const char *)) {
  s_log = log; static char arg0[] = "game"; static char *argv[] = {arg0, nullptr};
  AuroraConfig c{}; c.appName = title; c.logCallback = log_cb; c.logLevel = LOG_INFO; c.emulateXfb = true; c.gxProcessingMode = GX_PROCESSING_DRAIN;
  c.windowWidth = w; c.windowHeight = h; c.windowPosX = c.windowPosY = -1; c.vsync = false; c.allowCpuAdapter = headless != 0 || std::getenv("VIEW_CPU") != nullptr;   /* VIEW_CPU=1: tests in a window on a machine with no GPU */
  if (const char *b = std::getenv("VIEW_BACKEND")) c.desiredBackend = b[0] == 'v' ? BACKEND_VULKAN : b[0] == 'd' ? (std::string(b) == "d3d11" ? BACKEND_D3D11 : BACKEND_D3D12) : BACKEND_AUTO;   /* vulkan, d3d12, d3d11 */
  if (headless) { c.surface.type = AURORA_SURFACE_HEADLESS; c.surface.width = w; c.surface.height = h; }
  aurora_initialize(1, argv, &c); s_open = true; size(640, 480);
  s_stream = AuroraReadbackCreateStream();
  if (!events() || !begin()) return 0;
  if (std::getenv("VIEW_WAIT") ? std::getenv("VIEW_WAIT")[0] == (char)49 : headless) { const uint8_t wait[] = {0x50, 0, 0x42, 1}; GXCallDisplayList(wait, sizeof wait); }   /* tests: draws wait for their shaders */
  return 1;
}
void view_commands(const void *data, uint32_t n) { if (s_frame) GXCallDisplayList(data, n); }
void view_sync(void) { if (s_frame) AuroraGXSync(); }
/* Sound. The game's clock and the sound card's differ slightly, so the stream is played up to 0.5% faster or slower to keep about 60 ms queued. */
static SDL_AudioStream *s_audio; static uint32_t s_rate, s_gaps; static bool s_no_audio; float view_volume = 1;
void view_audio(const int16_t *lr, uint32_t frames, uint32_t rate) {
  if (s_no_audio || !frames) return;
  if (!s_audio || rate != s_rate) {
    if (s_audio) { SDL_DestroyAudioStream(s_audio); s_audio = nullptr; }
    const SDL_AudioSpec spec{SDL_AUDIO_S16LE, 2, (int)rate};
    if (!SDL_InitSubSystem(SDL_INIT_AUDIO) || !(s_audio = SDL_OpenAudioDeviceStream(SDL_AUDIO_DEVICE_DEFAULT_PLAYBACK, &spec, nullptr, nullptr))) { s_no_audio = true; if (s_log) s_log(2, (std::string("no sound: ") + SDL_GetError()).c_str()); return; }
    s_rate = rate; SDL_ResumeAudioStreamDevice(s_audio);
  }
  const int queued = SDL_GetAudioStreamQueued(s_audio) / 4, want = (int)rate * 60 / 1000;
  if (queued > want * 5) { SDL_ClearAudioStream(s_audio); return; }                           /* far ahead (after a stall): drop */
  if (!queued) { s_gaps++; const std::vector<int16_t> quiet((size_t)want * 2); SDL_PutAudioStreamData(s_audio, quiet.data(), (int)(quiet.size() * 2)); }
  SDL_SetAudioStreamGain(s_audio, view_volume); SDL_SetAudioStreamFrequencyRatio(s_audio, 1.0f + std::clamp((float)(queued - want) / (float)want * 0.005f, -0.005f, 0.005f));
  SDL_PutAudioStreamData(s_audio, lr, (int)(frames * 4));
}
uint32_t view_audio_gaps(void) { return s_gaps; }
int view_textures(const char *dir) {
  try {
    const std::filesystem::path p(dir);
    std::error_code e; if (!std::filesystem::is_directory(p, e)) return 0;
    return (int)aurora::texture::load_replacement_directory(p).registrations.size();
  } catch (...) { return -1; }
}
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
/* Keyboard: WASD stick, arrows C-stick, Space A, Shift B, E X, Q Y, F Z, R / T triggers L / R, Enter Start, IJKL D-pad. */
void view_pad(uint32_t p[7]) {
  enum { LEFT = 1, RIGHT = 2, DOWN = 4, UP = 8, Z = 0x10, R = 0x20, L = 0x40, A = 0x100, B = 0x200, X = 0x400, Y = 0x800, START = 0x1000 };
  uint32_t b = 0, l = 0, r = 0; int sx = 0, sy = 0, cx = 0, cy = 0;
  int n = 0; const bool *k = SDL_GetKeyboardState(&n);
  if (k && SDL_GetKeyboardFocus()) {
    const struct { SDL_Scancode c; uint32_t b; } m[] = {{SDL_SCANCODE_SPACE, A}, {SDL_SCANCODE_LSHIFT, B}, {SDL_SCANCODE_E, X}, {SDL_SCANCODE_Q, Y}, {SDL_SCANCODE_F, Z}, {SDL_SCANCODE_RETURN, START}, {SDL_SCANCODE_J, LEFT}, {SDL_SCANCODE_L, RIGHT}, {SDL_SCANCODE_K, DOWN}, {SDL_SCANCODE_I, UP}, {SDL_SCANCODE_R, L}, {SDL_SCANCODE_T, R}};
    for (const auto &e : m) if (k[e.c]) b |= e.b;
    sx = 90 * (k[SDL_SCANCODE_D] - k[SDL_SCANCODE_A]); sy = 90 * (k[SDL_SCANCODE_W] - k[SDL_SCANCODE_S]); cx = 90 * (k[SDL_SCANCODE_RIGHT] - k[SDL_SCANCODE_LEFT]); cy = 90 * (k[SDL_SCANCODE_UP] - k[SDL_SCANCODE_DOWN]);
    if (b & L) l = 255;
    if (b & R) r = 255;
  }
  static SDL_Gamepad *g;
  if (g && !SDL_GamepadConnected(g)) { SDL_CloseGamepad(g); g = nullptr; }
  if (!g) { static int wait; if (wait-- <= 0) { wait = 60; int c = 0; if (SDL_JoystickID *ids = SDL_GetGamepads(&c)) { if (c) g = SDL_OpenGamepad(ids[0]); SDL_free(ids); } } }
  if (g) {
    const struct { SDL_GamepadButton c; uint32_t b; } m[] = {{SDL_GAMEPAD_BUTTON_SOUTH, A}, {SDL_GAMEPAD_BUTTON_WEST, B}, {SDL_GAMEPAD_BUTTON_EAST, X}, {SDL_GAMEPAD_BUTTON_NORTH, Y}, {SDL_GAMEPAD_BUTTON_RIGHT_SHOULDER, Z}, {SDL_GAMEPAD_BUTTON_START, START}, {SDL_GAMEPAD_BUTTON_DPAD_LEFT, LEFT}, {SDL_GAMEPAD_BUTTON_DPAD_RIGHT, RIGHT}, {SDL_GAMEPAD_BUTTON_DPAD_DOWN, DOWN}, {SDL_GAMEPAD_BUTTON_DPAD_UP, UP}};
    for (const auto &e : m) if (SDL_GetGamepadButton(g, e.c)) b |= e.b;
    const auto ax = [&](SDL_GamepadAxis a) { const int v = SDL_GetGamepadAxis(g, a); return std::abs(v) < 5000 ? 0 : v / 350; };
    if (!sx) sx = ax(SDL_GAMEPAD_AXIS_LEFTX);
    if (!sy) sy = -ax(SDL_GAMEPAD_AXIS_LEFTY);
    if (!cx) cx = ax(SDL_GAMEPAD_AXIS_RIGHTX);
    if (!cy) cy = -ax(SDL_GAMEPAD_AXIS_RIGHTY);
    l = std::max<uint32_t>(l, SDL_GetGamepadAxis(g, SDL_GAMEPAD_AXIS_LEFT_TRIGGER) / 129); r = std::max<uint32_t>(r, SDL_GetGamepadAxis(g, SDL_GAMEPAD_AXIS_RIGHT_TRIGGER) / 129);
    if (l > 200) b |= L;
    if (r > 200) b |= R;
  }
  const auto c8 = [](int v) { return (uint32_t)std::clamp(128 + v, 28, 228); };
  p[0] = b; p[1] = c8(sx); p[2] = c8(sy); p[3] = c8(cx); p[4] = c8(cy); p[5] = l; p[6] = r;
}
void view_close(void) {
  for (int k = 0; k < 600 && s_open && !s_closed && !s_pending.empty(); k++) { if (!view_frame(s_w, s_h)) break; std::this_thread::sleep_for(std::chrono::milliseconds(5)); }   /* let screenshots arrive */
  if (s_open) { if (s_frame) aurora_end_frame(); s_open = false;
#ifdef _WIN32
    aurora::gfx::render_worker::synchronize(); aurora::gfx::shutdown_pipeline_cache();   /* keep the shaders; main ends the process without taking the GPU device down */
#else
    aurora_shutdown();
#endif
  } }
}
