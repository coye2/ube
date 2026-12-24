#include "view.h"
#include "ui/ui.h"
#include "online/online.h"
#include "discord.h"
#include <aurora/aurora.h>
#include <aurora/event.h>
#include <aurora/gfx.h>
#include <aurora/imgui.h>
#include <dolphin/gx.h>
#include <aurora/texture.hpp>
#include <dolphin/gx/GXAurora.h>
#include <dolphin/vi.h>
#include <SDL3/SDL_audio.h>
#include <SDL3/SDL_gamepad.h>
#include <SDL3/SDL_hints.h>
#include <SDL3/SDL_init.h>
#include <SDL3/SDL_keyboard.h>
#include <SDL3/SDL_mouse.h>
#include <SDL3/SDL_surface.h>
#include <SDL3/SDL_timer.h>
#include <SDL3/SDL_video.h>
namespace aurora::gfx::readback { extern uint32_t g_colorLimitWidth, g_colorLimitHeight; extern int g_colorYuv; }    /* view/aurora.patch */
unsigned long long picture_texture(uint32_t w, uint32_t h, const uint8_t *rgba);   /* view/picture.cpp */
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <type_traits>
#include <vector>
/* ---- playing online: online.dll next to this one, when it is there ---- */
#ifdef _WIN32
extern "C" { __declspec(dllimport) void *__stdcall LoadLibraryA(const char *); __declspec(dllimport) void *__stdcall GetProcAddress(void *, const char *); }
#endif
Net net; static const char *const SERVER = "ube-recomp.pwr97pnmkn.workers.dev";
static bool net_load() {
  static int tried; if (tried) return net.host != nullptr; tried = 1;
#ifdef _WIN32
  if (void *m = LoadLibraryA("online.dll")) { const auto get = [&](auto &f, const char *n) { f = reinterpret_cast<std::remove_reference_t<decltype(f)>>(GetProcAddress(m, n)); return f != nullptr; };
    if (!(get(net.stop, "online_stop") && get(net.state, "online_state") && get(net.wants, "online_wants") && get(net.frame, "online_frame") && get(net.audio, "online_audio") && get(net.pad, "online_pad") && get(net.paused, "online_paused") && get(net.join, "online_join") && get(net.picture, "online_picture") && get(net.sound, "online_sound") && get(net.send_pad, "online_send_pad") && get(net.name, "online_name") && get(net.tags, "online_tags") && get(net.host, "online_host"))) net = Net{}; else { get(net.size, "online_size"); get(net.how, "online_how"); get(net.frame_yuv, "online_frame_yuv"); get(net.seen, "online_seen"); if (!net.frame_yuv) net.size = nullptr; } }
#endif
  return net.host != nullptr;
}
bool net_start() { if (!net_load()) return false; const char *t = std::getenv("MAGMA_SERVER"); { const OnlineStyle y = name_style(true); net.name(set.name.c_str(), &y); } net.host(t ? t : SERVER, !t); return true; }   /* MAGMA_SERVER: tests, without encryption */
bool net_join(const char *code) { if (!net_load()) return false; const char *t = std::getenv("MAGMA_SERVER"); { const OnlineStyle y = name_style(true); net.name(set.name.c_str(), &y); } net.join(t ? t : SERVER, !t, code); return true; }
std::string net_link(const char *code) { const char *t = std::getenv("MAGMA_SERVER"); return std::string(t ? "http://" : "https://") + (t ? t : SERVER) + "/magma/?c=" + code; }
static void (*s_log)(int, const char *);
static bool s_open, s_frame, s_closed;
static uint32_t s_w, s_h;
static AuroraReadbackStream s_stream, s_live[6]; static uint32_t s_live_n;     /* a stream keeps only its newest picture: the ones for a friend take turns with six */ static std::string s_shot; static uint64_t s_key;
struct Pending { std::string path; uint32_t w, h; uint64_t key; AuroraReadbackStream from; Uint64 at; int yuv = 0; }; static std::vector<Pending> s_pending;
static void log_cb(AuroraLogLevel level, const char *module, const char *message, unsigned int) { if (s_log) { std::string t = std::string(module) + ": " + message; s_log((int)level, t.c_str()); } }

/* ---- controllers and button pictures ---- */
static std::string s_folder; static bool s_magma_game, s_menu_ok, s_last_pad, s_front = true;
static SDL_Gamepad *s_pad;
SDL_Gamepad *the_pad() {
  if (s_pad && !SDL_GamepadConnected(s_pad)) { SDL_CloseGamepad(s_pad); s_pad = nullptr; s_last_pad = false; apply_icons(); }
  if (!s_pad) { static Uint64 next; const Uint64 t = SDL_GetTicks(); if (t >= next) { next = t + 1000; int c = 0; if (SDL_JoystickID *ids = SDL_GetGamepads(&c)) { if (c && (s_pad = SDL_OpenGamepad(ids[0]))) { s_last_pad = true; apply_icons(); } SDL_free(ids); } } }
  return s_pad;
}
/* player 2: the second gamepad plugged in, or the keyboard when that is chosen (then the first gamepad is player 1's alone) */
static SDL_Gamepad *s_pad2;
static bool keys2() { return set.player2 && s_pad; }
static SDL_Gamepad *pad2() {
  if (s_pad2 && (!SDL_GamepadConnected(s_pad2) || s_pad2 == s_pad)) { SDL_CloseGamepad(s_pad2); s_pad2 = nullptr; }
  if (!s_pad2 && s_pad) { static Uint64 next; const Uint64 t = SDL_GetTicks(); if (t >= next) { next = t + 1000; int c = 0; if (SDL_JoystickID *ids = SDL_GetGamepads(&c)) { for (int i = 0; i < c && !s_pad2; i++) if (ids[i] != SDL_GetGamepadID(s_pad)) s_pad2 = SDL_OpenGamepad(ids[i]); SDL_free(ids); } } }
  return s_pad2;
}
int current_style() {
  if (set.style) return set.style;
  if (!s_last_pad || !s_pad) return 3;
  const SDL_GamepadType t = SDL_GetGamepadType(s_pad); return t == SDL_GAMEPAD_TYPE_PS3 || t == SDL_GAMEPAD_TYPE_PS4 || t == SDL_GAMEPAD_TYPE_PS5 ? 2 : 1;
}
std::string glyph_pad(int code, int style) {
  const bool ps = style == 2;
  switch (code) {
    case SDL_GAMEPAD_BUTTON_SOUTH: return ps ? "ps_cross" : "xb_a"; case SDL_GAMEPAD_BUTTON_EAST: return ps ? "ps_circle" : "xb_b"; case SDL_GAMEPAD_BUTTON_WEST: return ps ? "ps_square" : "xb_x"; case SDL_GAMEPAD_BUTTON_NORTH: return ps ? "ps_triangle" : "xb_y";
    case SDL_GAMEPAD_BUTTON_LEFT_SHOULDER: return ps ? "ps_l1" : "xb_lb"; case SDL_GAMEPAD_BUTTON_RIGHT_SHOULDER: return ps ? "ps_r1" : "xb_rb"; case TRIGGER + SDL_GAMEPAD_AXIS_LEFT_TRIGGER: return ps ? "ps_l2" : "xb_lt"; case TRIGGER + SDL_GAMEPAD_AXIS_RIGHT_TRIGGER: return ps ? "ps_r2" : "xb_rt";
    case SDL_GAMEPAD_BUTTON_LEFT_STICK: return "stick_l_in"; case SDL_GAMEPAD_BUTTON_RIGHT_STICK: return "stick_r_in"; case SDL_GAMEPAD_BUTTON_START: return "menu"; case SDL_GAMEPAD_BUTTON_BACK: case SDL_GAMEPAD_BUTTON_TOUCHPAD: return "view";
    case SDL_GAMEPAD_BUTTON_DPAD_UP: return "dpad_up"; case SDL_GAMEPAD_BUTTON_DPAD_DOWN: return "dpad_down"; case SDL_GAMEPAD_BUTTON_DPAD_LEFT: return "dpad_left"; case SDL_GAMEPAD_BUTTON_DPAD_RIGHT: return "dpad_right"; default: return code < 0 ? "" : "key_other";
  }
}
std::string glyph_key(int k) {
  if (k < 0) return "";
  if (k >= SDL_SCANCODE_A && k <= SDL_SCANCODE_Z) return std::string("key_") + (char)('a' + k - SDL_SCANCODE_A);
  if (k >= SDL_SCANCODE_1 && k <= SDL_SCANCODE_9) return std::string("key_") + (char)('1' + k - SDL_SCANCODE_1);
  static const std::map<int, const char *> names = {{SDL_SCANCODE_0, "key_0"}, {SDL_SCANCODE_SPACE, "key_space"}, {SDL_SCANCODE_LSHIFT, "key_shift"}, {SDL_SCANCODE_RSHIFT, "key_shift"}, {SDL_SCANCODE_LCTRL, "key_ctrl"}, {SDL_SCANCODE_RCTRL, "key_ctrl"}, {SDL_SCANCODE_LALT, "key_alt"}, {SDL_SCANCODE_RALT, "key_alt"},
    {SDL_SCANCODE_TAB, "key_tab"}, {SDL_SCANCODE_RETURN, "key_enter"}, {SDL_SCANCODE_ESCAPE, "key_esc"}, {SDL_SCANCODE_BACKSPACE, "key_back"}, {SDL_SCANCODE_UP, "key_up"}, {SDL_SCANCODE_DOWN, "key_down"}, {SDL_SCANCODE_LEFT, "key_left"}, {SDL_SCANCODE_RIGHT, "key_right"}};
  const auto n = names.find(k); return n == names.end() ? "key_other" : n->second;
}
std::string glyph(int act, int style) { return style == 3 ? glyph_key(set.key[act]) : glyph_pad(set.pad[act], style); }
static std::string icon_file(const std::string &n) { return s_folder + "/icons/" + n + ".png"; }
unsigned long long icon_texture(const std::string &n) {
  static std::map<std::string, unsigned long long> have; const auto h = have.find(n); if (h != have.end()) return h->second;
  unsigned long long t = 0;
  if (SDL_Surface *f = s_folder.empty() ? nullptr : SDL_LoadPNG(icon_file(n).c_str())) { if (SDL_Surface *c = SDL_ConvertSurface(f, SDL_PIXELFORMAT_RGBA32)) { std::vector<uint8_t> px((size_t)c->w * c->h * 4); for (int y = 0; y < c->h; y++) std::copy_n((uint8_t *)c->pixels + y * c->pitch, c->w * 4, px.data() + (size_t)y * c->w * 4); t = (unsigned long long)aurora_imgui_add_texture((uint32_t)c->w, (uint32_t)c->h, px.data()); SDL_DestroySurface(c); } SDL_DestroySurface(f); }
  return have[n] = t;
}
/* icons/buttons.txt (tools/icons.mjs) names the game's own button pictures; ours are registered in their place, like an HD texture */
static aurora::texture::ReplacementGroup s_icons, s_pack, s_made; static int s_pack_n, s_made_n, s_icon_style;
static bool read_icon(void *file, const char *path, std::vector<uint8_t> &out) {
  if (std::string(path).find("_mip") != std::string::npos) return false;
  std::ifstream f(*(const std::string *)file, std::ios::binary); if (!f) return false; out.assign(std::istreambuf_iterator<char>(f), {}); return !out.empty();
}
/* Volcano Island keeps its buttons in a font sheet, between the letters. For every kind of controller there is a copy of the sheet with our
 * pictures over them (icons/sheet-<style>.png), made from the enlarged one when the program starts or a button is given another job. */
static const char *const SHEET = "tex1_512x512_c7d5158880532b38_dee0d77cbb3f1f6f_9";
static const struct { int act; short x, y, w, h; } SHEET_AT[] = {{A_A, 151, 191, 25, 25}, {A_B, 451, 199, 25, 25}, {A_X, 178, 188, 21, 32}, {A_X, 480, 195, 24, 38}, {A_Y, 352, 194, 41, 27}, {A_L, 268, 195, 37, 25}, {A_R, 309, 195, 37, 25}, {A_Z, 1, 218, 49, 17}, {-1, 119, 190, 27, 26}, {-2, 319, 226, 36, 36}, {-3, 239, 226, 30, 30}};
static std::mutex s_sheet_m; static std::string s_sheet_of[5];
static bool make_sheet(int style, const std::vector<std::string> &g) {      /* g: our picture for every place */
  std::string key; for (auto &x : g) key += x + " "; const std::lock_guard<std::mutex> l(s_sheet_m); if (s_sheet_of[style] == key) return true;
  SDL_Surface *f = SDL_LoadPNG((s_folder + "/textures-made/c7/" + SHEET + ".png").c_str()); if (!f) return false; SDL_Surface *t = SDL_ConvertSurface(f, SDL_PIXELFORMAT_RGBA32); SDL_DestroySurface(f); if (!t) return false; const float k = (float)t->w / 512;
  for (size_t i = 0; i < g.size(); i++) {
    if (g[i].empty()) continue; SDL_Surface *p = SDL_LoadPNG(icon_file(g[i]).c_str()); if (!p) continue; SDL_Surface *c = SDL_ConvertSurface(p, SDL_PIXELFORMAT_RGBA32); SDL_DestroySurface(p); if (!c) continue;
    int x0 = c->w, y0 = c->h, x1 = 0, y1 = 0; for (int y = 0; y < c->h; y++) for (int x = 0; x < c->w; x++) if (((uint8_t *)c->pixels)[y * c->pitch + 4 * x + 3] > 8) { x0 = std::min(x0, x); x1 = std::max(x1, x + 1); y0 = std::min(y0, y); y1 = std::max(y1, y + 1); }
    const auto &at = SHEET_AT[i]; const SDL_Rect box{(int)(at.x * k), (int)(at.y * k), (int)(at.w * k), (int)(at.h * k)}; SDL_FillSurfaceRect(t, &box, 0);
    if (x1 > x0 && y1 > y0) { const float z = std::min((float)box.w / (float)(x1 - x0), (float)box.h / (float)(y1 - y0)); const SDL_Rect from{x0, y0, x1 - x0, y1 - y0}; SDL_Rect to{0, 0, (int)((float)from.w * z), (int)((float)from.h * z)}; to.x = box.x + (box.w - to.w) / 2; to.y = box.y + (box.h - to.h) / 2; SDL_SetSurfaceBlendMode(c, SDL_BLENDMODE_NONE); SDL_BlitSurfaceScaled(c, &from, t, &to, SDL_SCALEMODE_LINEAR); }
    SDL_DestroySurface(c);
  }
  const bool ok = SDL_SavePNG(t, (icon_file("sheet-" + std::to_string(style)) + ".new").c_str()); SDL_DestroySurface(t); std::error_code e; if (ok) std::filesystem::rename(icon_file("sheet-" + std::to_string(style)) + ".new", icon_file("sheet-" + std::to_string(style)), e); if (ok && !e) s_sheet_of[style] = key; return ok && !e;
}
static std::vector<std::string> sheet_pictures(int style) { std::vector<std::string> g; for (const auto &a : SHEET_AT) g.push_back(a.act >= 0 ? glyph(a.act, style) : a.act == -1 ? "dpad" : a.act == -2 ? (style == 3 ? "key_wasd" : "stick_l") : style == 3 ? "key_arrows" : "stick_r"); return g; }
void apply_icons() {
  if (!s_open || s_folder.empty()) return;
  static std::vector<std::unique_ptr<std::string>> keep;                                     /* the files' names: used by the loader's threads */
  aurora::texture::unregister_replacements(s_icons); s_icons.registrations.clear(); const int style = s_icon_style = current_style(); if (style == 4) return;
  if (s_magma_game) {
    static bool first = true; if (first) { first = false; std::vector<std::string> g[4]; for (int k = 1; k < 4; k++) g[k] = sheet_pictures(k); std::thread([a = g[1], b = g[2], c = g[3]] { make_sheet(1, a); make_sheet(2, b); make_sheet(3, c); }).detach(); }      /* so that switching later takes no time */
    if (!make_sheet(style, sheet_pictures(style))) return; keep.push_back(std::make_unique<std::string>(icon_file("sheet-" + std::to_string(style)))); aurora::texture::ReplacementOptions o; o.priority = 100;
    const auto reg = aurora::texture::register_virtual_replacement(std::string(SHEET) + ".png", {read_icon, keep.back().get()}, o); if (reg.id) s_icons.registrations.push_back(reg); return;
  }
  std::ifstream list(s_folder + "/icons/buttons.txt"); std::string gc, form, name;
  while (list >> gc >> form >> name) {
    static const std::map<std::string, int> act = {{"a", A_A}, {"b", A_B}, {"x", A_X}, {"y", A_Y}, {"z", A_Z}, {"l", A_L}, {"r", A_R}, {"start", A_START}, {"up", A_DU}}; const auto a = act.find(gc);
    std::string g = a != act.end() ? glyph(a->second, style) : gc == "stick" ? (style == 3 ? "key_wasd" : "stick_l") : gc == "cstick" ? (style == 3 ? "key_arrows" : "stick_r") : gc == "dpad" ? "dpad" : ""; if (g.empty()) continue;
    keep.push_back(std::make_unique<std::string>(icon_file((form == "f" ? "" : form + "_") + g))); aurora::texture::ReplacementOptions o; o.priority = 100;
    const auto reg = aurora::texture::register_virtual_replacement(name + ".png", {read_icon, keep.back().get()}, o); if (reg.id) s_icons.registrations.push_back(reg);
  }
}
int texture_files(bool made) { return made ? s_made_n : s_pack_n; }
const char *texture_folder() { static std::string f; f = s_folder + "/textures"; return f.c_str(); }
void reload_textures() {
  aurora::texture::unregister_replacements(s_pack); s_pack.registrations.clear(); s_pack_n = 0; aurora::texture::unregister_replacements(s_made); s_made.registrations.clear(); s_made_n = 0; if (s_folder.empty() || !set.textures) return;
  try {                                                                                      /* the pack tools/hd-pack.mjs made from the disc; a pack of the player's own goes over it */
    std::error_code e; const std::filesystem::path p(s_folder + "/textures-made"); aurora::texture::ReplacementOptions o; o.priority = -10;
    if (std::filesystem::exists(p / "done.txt", e)) { s_made = aurora::texture::load_replacement_directory(p, o); s_made_n = (int)s_made.registrations.size(); if (s_log) s_log(2, ("HD textures: " + std::to_string(s_made_n) + " built in").c_str()); }
  } catch (...) {}
  try { std::error_code e; const std::filesystem::path p(texture_folder()); if (std::filesystem::is_directory(p, e)) { s_pack = aurora::texture::load_replacement_directory(p); s_pack_n = (int)s_pack.registrations.size(); } } catch (...) {}
}
void apply_video() {
  if (!s_menu_ok) return;
  VISetWindowFullscreen(set.fullscreen != 0); VISetFrameBufferScale((float)set.scale); aurora_enable_vsync(set.vsync != 0); AuroraSetViewportPolicy(set.shape == 1 ? AURORA_VIEWPORT_FIT : AURORA_VIEWPORT_STRETCH);
}

static bool events() {
  bool dev = s_last_pad;
  for (const AuroraEvent *e = aurora_update(); e && e->type != AURORA_NONE; ++e) {
    if (e->type == AURORA_EXIT) s_closed = true;
    if (e->type != AURORA_SDL_EVENT) continue;
    const SDL_Event &v = e->sdl;
    switch (v.type) {
      case SDL_EVENT_KEY_DOWN:
        if (v.key.repeat) break;
        if (!keys2()) dev = false;
        if (ui_key(v.key.scancode)) break;
        if (v.key.scancode == SDL_SCANCODE_RETURN && (v.key.mod & SDL_KMOD_ALT)) { set.fullscreen = !set.fullscreen; apply_video(); settings_save(); }
        else if (v.key.scancode == set.key[A_MENU] && s_menu_ok) ui_open = !ui_open;
        else if (v.key.scancode == SDL_SCANCODE_F2 && s_menu_ok) { set.player2 = !set.player2; settings_save(); ui_note(!set.player2 ? "The keyboard is player 1 again" : s_pad ? "The keyboard is player 2: press Enter to join" : "Connect a controller for player 1 first"); }
        break;
      case SDL_EVENT_GAMEPAD_BUTTON_DOWN: dev = true; if (ui_button(v.gbutton.button)) break; if (v.gbutton.button == set.pad[A_MENU] && s_menu_ok) ui_open = !ui_open; break;
      case SDL_EVENT_GAMEPAD_AXIS_MOTION: if (v.gaxis.value > 20000) { dev = true; if (v.gaxis.axis >= SDL_GAMEPAD_AXIS_LEFT_TRIGGER) ui_button(TRIGGER + v.gaxis.axis); } else if (v.gaxis.value < -20000) dev = true; break;
      case SDL_EVENT_WINDOW_FOCUS_LOST: s_front = false; break;
      case SDL_EVENT_WINDOW_FOCUS_GAINED: s_front = true; break;
      default: break;
    }
  }
  if (dev != s_last_pad) { s_last_pad = dev; if (current_style() != s_icon_style) apply_icons(); }
  return !s_closed;
}
#ifdef _WIN32
extern "C" { struct Power { unsigned char ac, flag, percent, saver; unsigned long life, full; }; __declspec(dllimport) int __stdcall GetSystemPowerStatus(Power *); }
static int on_battery() { Power p{}; return GetSystemPowerStatus(&p) && p.ac == 0; }
#else
static int on_battery() { return 0; }
#endif
static bool begin() {
  for (int k = 0; !(s_frame = aurora_begin_frame()); k++) { if (!events() || k > 200000) return false; }
  return true;
}
static void size(uint32_t w, uint32_t h) {
  if (w == s_w && h == s_h) return;
  s_w = w; s_h = h;
  GXRenderModeObj m = GXNtsc480IntDf; m.fbWidth = (u16)w; m.efbHeight = (u16)h; m.xfbHeight = (u16)h; VIConfigure(&m);
}
static double s_cost[4]; static uint32_t s_costs;                            /* ms: showing, waiting for a new picture, fetching pictures for the friend, copying out; since the last line in the log */
struct Cost { int k; Uint64 t = SDL_GetTicksNS(); explicit Cost(int i) : k(i) {} ~Cost() { s_cost[k] += (double)(SDL_GetTicksNS() - t) / 1e6; } };
static void collect() {
  const Cost cost(2);
  for (size_t k = 0; k < s_pending.size();) {
    Pending &p = s_pending[k]; static std::vector<uint8_t> px; px.resize((size_t)p.w * p.h * 4); AuroraReadbackDest d{p.key, px.data(), (u32)px.size(), GX_FALSE};
    if (!AuroraReadbackGet(p.from, &d, 1) || !d.found) { if (p.path.empty() && SDL_GetTicks() - p.at > 500) s_pending.erase(s_pending.begin() + k); else ++k; continue; }
    if (p.path.empty()) { if (p.yuv) net.frame_yuv(px.data(), p.w * 4, p.h * 2 / 3, p.yuv); else if (net.frame) net.frame(px.data(), p.w, p.h, (float)p.w / (float)p.h, 1); s_pending.erase(s_pending.begin() + k); continue; }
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
static const char *const APP_ID = "1585418142044397772";                    /* Magma's own Discord application (public, not a secret); discord_id= in the settings replaces it */
std::string discord_id() { return APP_ID; }
extern "C" {
int view_open(const char *title, uint32_t w, uint32_t h, int headless, void (*log)(int, const char *)) {
  if (const char *t = std::getenv("VIEW_TITLE")) title = t;               /* tests: another game's menu */
  ui_brand(s_magma_game = !std::strcmp(title, "Magma"));
  s_log = log; static char arg0[] = "game"; static char *argv[] = {arg0, nullptr};
  AuroraConfig c{}; c.appName = title; c.logCallback = log_cb; c.logLevel = LOG_INFO; c.emulateXfb = true; c.gxProcessingMode = GX_PROCESSING_DRAIN;
  c.windowWidth = w; c.windowHeight = h; c.windowPosX = c.windowPosY = -1; c.vsync = !headless && set.vsync; c.msaa = !headless && set.msaa ? 4 : 1; c.maxTextureAnisotropy = headless ? 1 : (uint16_t)set.aniso; c.startFullscreen = !headless && set.fullscreen; c.imGuiInitCallback = headless ? nullptr : [](const AuroraWindowSize *) { ui_fonts(); }; c.allowCpuAdapter = headless != 0 || std::getenv("VIEW_CPU") != nullptr;   /* VIEW_CPU=1: tests in a window on a machine with no GPU */
  if (const char *b = std::getenv("VIEW_BACKEND")) c.desiredBackend = b[0] == 'v' ? BACKEND_VULKAN : b[0] == 'd' ? (std::string(b) == "d3d11" ? BACKEND_D3D11 : BACKEND_D3D12) : BACKEND_AUTO;   /* vulkan, d3d12, d3d11 */
  if (headless) { c.surface.type = AURORA_SURFACE_HEADLESS; c.surface.width = w; c.surface.height = h; }
  SDL_SetHint(SDL_HINT_MOUSE_FOCUS_CLICKTHROUGH, "1");                    /* the click that brings the window to the front counts too */
  aurora_initialize(1, argv, &c); s_open = true; size(640, 480);
  s_stream = AuroraReadbackCreateStream(); for (auto &x : s_live) x = AuroraReadbackCreateStream();
  if (!events() || !begin()) return 0;
  if (std::getenv("VIEW_WAIT") ? std::getenv("VIEW_WAIT")[0] == (char)49 : headless) { const uint8_t wait[] = {0x50, 0, 0x42, 1}; GXCallDisplayList(wait, sizeof wait); }   /* tests: draws wait for their shaders */
  if (!headless && aurora_get_window()) SDL_RaiseWindow(aurora_get_window());
  if (!headless) { s_menu_ok = true; reload_textures(); apply_icons(); apply_video(); if (const char *p = std::getenv("NAGI_PAGE")) { ui_open_page(std::atoi(p)); ui_open = true; } }
  return 1;
}
void view_commands(const void *data, uint32_t n) { if (s_frame) GXCallDisplayList(data, n); }
void view_sync(void) { if (s_frame) AuroraGXSync(); }
/* Sound. The game's clock and the sound card's differ slightly, so the stream is played up to 0.5% faster or slower to keep about 60 ms queued. */
static SDL_AudioStream *s_audio; static uint32_t s_rate, s_gaps; static bool s_no_audio; 
static int s_reserve = 60;                                                /* ms of sound kept waiting; more when it comes over a network */
void view_audio(const int16_t *lr, uint32_t frames, uint32_t rate) {
  if (net.audio && frames) net.audio(lr, frames, rate);
  if (s_no_audio || !frames) return;
  if (!s_audio || rate != s_rate) {
    if (s_audio) { SDL_DestroyAudioStream(s_audio); s_audio = nullptr; }
    const SDL_AudioSpec spec{SDL_AUDIO_S16LE, 2, (int)rate};
    if (!SDL_InitSubSystem(SDL_INIT_AUDIO) || !(s_audio = SDL_OpenAudioDeviceStream(SDL_AUDIO_DEVICE_DEFAULT_PLAYBACK, &spec, nullptr, nullptr))) { s_no_audio = true; if (s_log) s_log(2, (std::string("no sound: ") + SDL_GetError()).c_str()); return; }
    s_rate = rate; SDL_ResumeAudioStreamDevice(s_audio);
  }
  const int queued = SDL_GetAudioStreamQueued(s_audio) / 4, want = (int)rate * s_reserve / 1000;
  if (queued > want * 5) { SDL_ClearAudioStream(s_audio); return; }                           /* far ahead (after a stall): drop */
  if (!queued) { s_gaps++; if (s_reserve > 60) s_reserve = std::min(240, s_reserve + 20); const std::vector<int16_t> quiet((size_t)want * 2); SDL_PutAudioStreamData(s_audio, quiet.data(), (int)(quiet.size() * 2));
    static std::vector<int16_t> in; in.assign(lr, lr + (size_t)frames * 2); for (uint32_t i = 0, n = std::min(frames, rate / 200); i < n; i++) for (int c = 0; c < 2; c++) in[2 * i + c] = (int16_t)(in[2 * i + c] * (int)i / (int)n);      /* comes in softly, no click */
    SDL_SetAudioStreamGain(s_audio, !s_front && set.quiet_background ? 0.0f : (float)(set.volume * set.volume) / 10000.0f); SDL_PutAudioStreamData(s_audio, in.data(), (int)(frames * 4)); return; }
  SDL_SetAudioStreamGain(s_audio, !s_front && set.quiet_background ? 0.0f : (float)(set.volume * set.volume) / 10000.0f); SDL_SetAudioStreamFrequencyRatio(s_audio, 1.0f + std::clamp((float)(queued - want) / (float)want * 0.005f, -0.005f, 0.005f));
  SDL_PutAudioStreamData(s_audio, lr, (int)(frames * 4));
}
uint32_t view_audio_gaps(void) { return s_gaps; }
int view_shot(const char *path) { s_shot = path; return 1; }
static bool s_skipping; static double s_paused_ms;
static void tell_discord(int hero1, int hero2, bool in_game);
static bool menu_frame(bool launcher, bool *play, int (*check)(const char *, char *, int)) {
  static Uint64 next; const Uint64 now = SDL_GetTicksNS(); if (now < next) SDL_DelayNS(next - now); next = std::max(now, next) + 16666666;
  the_pad(); if (launcher) tell_discord(-1, -1, false); if (s_frame) { ui_draw(launcher, play, check); aurora_end_frame(); } s_frame = false; collect(); return events() && begin();
}
void view_settings(const char *file, const char *folder) { if (file) settings_file(file); if (folder) s_folder = folder; }
const char *view_disc(const char *use) { if (use && *use && set.disc.empty()) { set.disc = use; settings_save(); } return set.disc.c_str(); }
int view_language(void) { return set.language; }
void view_splash(void) {
  if (!s_menu_ok || s_folder.empty() || !std::filesystem::exists(s_folder + "/boot.png")) return;
  const unsigned long long t = icon_texture("../boot"); if (!t) return;
  int bw = 16, bh = 9; if (SDL_Surface *f = SDL_LoadPNG((s_folder + "/boot.png").c_str())) { bw = f->w; bh = f->h; SDL_DestroySurface(f); }
  const auto pressed = [] { int n = 0; const bool *k = SDL_GetKeyboardState(&n); for (int i = 4; k && s_front && i < n; i++) if (k[i]) return true; SDL_Gamepad *g = the_pad(); for (int b = 0; g && b < SDL_GAMEPAD_BUTTON_COUNT; b++) if (SDL_GetGamepadButton(g, (SDL_GamepadButton)b)) return true; return false; };
  const Uint64 t0 = SDL_GetTicksNS(); Uint64 next = t0;
  for (bool on = true; on && !s_closed;) {
    const Uint64 now = SDL_GetTicksNS(); if (now < next) SDL_DelayNS(next - now); next = std::max(now, next) + 16666666;
    if (s_frame) { on = ui_splash(t, (float)bw / (float)bh, (double)(SDL_GetTicksNS() - t0) / 1e9, pressed()); aurora_end_frame(); } s_frame = false; collect(); if (!events() || !begin()) return;
  }
}
static void read_pad(uint32_t p[7], SDL_Gamepad *g, bool keys);
/* a friend's game on this screen, until one of the two ends it. false = the window was closed */
static bool client_loop() {
  unsigned long long pic = 0; float aspect = 16.0f / 9; Uint64 drawn = 0, sent = 0; bool told = false; ui_open = false; static int16_t pcm[9600]; SDL_HideCursor(); s_reserve = 100;
  for (;;) {
    OnlineState o; net.state(&o); if (!o.joining || o.state != ONLINE_PLAYING) break; SDL_UpdateGamepads();
    const uint8_t *px; uint32_t w, h; bool fresh = false; if (net.picture(&px, &w, &h)) { pic = picture_texture(w, h, px); aspect = (float)w / (float)h; fresh = true; if (!told) { told = true; ui_note("Press Start to join in. Esc opens the menu"); } }
    if (const uint32_t n = net.sound(pcm, 4800)) view_audio(pcm, n, 48000);
    const Uint64 now = SDL_GetTicksNS(); if (now - sent > 4000000) { sent = now; uint32_t p[7]; read_pad(p, the_pad(), true); net.send_pad(p); }
    if (!fresh && now - drawn < 30000000) { SDL_DelayNS(500000); continue; } drawn = now;
    tell_discord(-1, -1, false); if (o.paused) ui_note("Your friend opened the menu");
    if (s_frame) { if (pic) ui_picture(pic, 1, aspect); if (!ui_open && !o.paused && net.tags) { OnlineTags t; net.tags(&t, 0); ui_names(t, aspect); } if (ui_open) { SDL_ShowCursor(); ui_draw(false, nullptr, nullptr); } else { SDL_HideCursor(); ui_overlay(false); } aurora_end_frame(); } s_frame = false;
    if (!events() || !begin()) return false; if (ui_quit) return false;
  }
  SDL_ShowCursor(); s_reserve = 60; return true;
}
static bool client_here() { if (!net.state) return false; OnlineState o; net.state(&o); return o.joining && o.state == ONLINE_PLAYING; }
void view_join(const char *code) {
  ui_client(); ui_open_page(8); if (code && *code) net_join(code);
  while (!ui_quit) { if (!menu_frame(true, nullptr, nullptr)) return; if (client_here()) { if (!client_loop()) return; ui_open_page(8); } }
}
int view_launcher(int (*check)(const char *path, char *message, int n)) {
  bool play = false; while (!play && !ui_quit) { if (!menu_frame(true, &play, check)) return 0; if (client_here()) { if (!client_loop()) return 0; ui_open_page(8); } }
  ui_open = false; return play && !ui_quit;
}
static bool held(int act, SDL_Gamepad *g = s_pad, bool keys = true) {
  int n = 0; const bool *k = SDL_GetKeyboardState(&n); if (keys && k && s_front && set.key[act] >= 0 && set.key[act] < n && k[set.key[act]]) return true;
  const int c = set.pad[act]; if (!g || c < 0) return false;
  return c >= TRIGGER ? SDL_GetGamepadAxis(g, (SDL_GamepadAxis)(c - TRIGGER)) > 16000 : SDL_GetGamepadButton(g, (SDL_GamepadButton)c);
}
void view_state(int scene, ViewState *o) {
  const bool go = s_menu_ok && ((set.cutscenes == 2 && scene == 1) || (set.cutscenes >= 1 && scene && held(A_SKIP)));
  s_skipping = go; o->speed = go ? set.skip_speed : 1; o->press_a = go && scene == 1; o->paused_ms = s_paused_ms; s_paused_ms = 0; o->plain_icons = s_menu_ok && !s_icons.registrations.empty(); o->rumble_ok = set.rumble;
  o->wide = 1; o->hud_edge = set.hud_edge; if (s_menu_ok && !set.shape) { const AuroraWindowSize z = aurora_get_window_size(); if (z.width && z.height) o->wide = std::clamp((float)z.width / (float)z.height * 0.75f, 1.0f, 2.7f); }
}
void view_rumble(int on) { static int was; on = on && set.rumble; static Uint64 at; const Uint64 t = SDL_GetTicks(); if (!s_pad || (on == was && !(on && t - at > 400))) return; was = on; at = t; SDL_RumbleGamepad(s_pad, on ? 0x6000 : 0, on ? 0x9000 : 0, on ? 600 : 0); }
static unsigned long long s_picture; static float s_zoom = 1;
void view_picture(const uint8_t *rgba, uint32_t w, uint32_t h, float zoom) { s_zoom = zoom; if (net.wants && net.wants()) net.frame(rgba, w, h, 4.0f / 3, zoom); if (s_open && s_menu_ok) s_picture = picture_texture(w, h, rgba); }
int view_idle(void) { return s_open && events() ? 1 : 0; }
static OnlineTags s_tags;
static void tell_discord(int hero1, int hero2, bool in_game) {
  static Uint64 next; const Uint64 n = SDL_GetTicks(); if (!s_magma_game || n < next) return; next = n + 1000; const std::string id = set.discord_id.empty() ? APP_ID : set.discord_id; if (id.empty()) return;
  static const char *const HERO[] = {"Danny Phantom", "SpongeBob", "Timmy Turner", "Sam Manson", "Sandy Cheeks", "Patrick"}; DiscordInfo i{}; OnlineState o{}; if (net.state) net.state(&o); const auto h = [&](int k) { return k >= 0 && k < 6 ? HERO[k] : nullptr; };
  std::snprintf(i.image, sizeof i.image, "https://%s/magma/icon.png", SERVER); const char *a = h(hero1), *b = h(hero2);
  if (o.joining && o.state == ONLINE_PLAYING) { std::snprintf(i.details, sizeof i.details, "In a friend's game"); std::snprintf(i.state, sizeof i.state, "Online co-op"); i.players = 2; }
  else if (!in_game) std::snprintf(i.details, sizeof i.details, "In the menu");
  else { if (a && b) std::snprintf(i.details, sizeof i.details, "%s and %s", a, b); else if (a) std::snprintf(i.details, sizeof i.details, "Playing as %s", a); else std::snprintf(i.details, sizeof i.details, "Battle for Volcano Island");
    if (o.state == ONLINE_PLAYING) { std::snprintf(i.state, sizeof i.state, "Online co-op"); i.players = 2; } else if (o.state == ONLINE_WAITING) { std::snprintf(i.state, sizeof i.state, "Waiting for a friend"); i.players = 1; if (set.discord_join) std::snprintf(i.join, sizeof i.join, "https://%s/magma/?c=%s", SERVER, o.code); } else std::snprintf(i.state, sizeof i.state, b ? "Two players" : "Solo"); }
  discord_show(id.c_str(), set.discord ? &i : nullptr);
}
void view_tags(const int on[2], const float xy[4], const int who[2]) {
  tell_discord(who[0], who[1], true);
  OnlineTags t{}; for (int k = 0; k < 2; k++) { t.on[k] = on[k]; t.x[k] = xy[2 * k]; t.y[k] = xy[2 * k + 1]; } bool here = false; if (net.tags) { net.tags(&t, 1); OnlineState o; net.state(&o); here = o.state == ONLINE_PLAYING; }
  std::snprintf(t.name[0], sizeof t.name[0], "%s", set.name.c_str()); t.style[0] = name_style(true); if (!here) { std::snprintf(t.name[1], sizeof t.name[1], "%s", set.name2.c_str()); t.style[1] = name_style(false); } s_tags = t;
}
int view_frame(uint32_t w, uint32_t h) {
  if (!s_open || s_closed) return 0;
  if (s_frame && s_menu_ok && s_picture) ui_picture(s_picture, s_zoom);
  s_picture = 0;
  if (s_frame && s_menu_ok && !ui_open && (s_tags.on[0] || s_tags.on[1])) { const AuroraWindowSize z = aurora_get_window_size(); ui_names(s_tags, set.shape == 1 || !z.height ? 4.0f / 3 : std::clamp((float)z.width / (float)z.height, 4.0f / 3, 3.6f)); }
  { static Uint64 next; const Uint64 t = SDL_GetTicks(); if (t >= next && s_costs) { next = t + 5000; char m[200]; const double n = s_costs; std::snprintf(m, sizeof m, "ms per picture: showing %.1f, next %.1f, fetching %.1f, copying %.1f; %.0f a second%s", s_cost[0] / n, s_cost[1] / n, s_cost[2] / n, s_cost[3] / n, aurora_get_fps(), on_battery() ? "; on battery" : ""); if (s_log) s_log(2, m); for (double &c : s_cost) c = 0; s_costs = 0; } }
  { static int was = -1; static Uint64 next; const Uint64 t = SDL_GetTicks(); if (t >= next) { next = t + 3000; const int b = on_battery(); if (b && was != 1) ui_note("On battery the laptop slows down. Plug it in for 60 fps"); was = b; } }
  if (net.state) { static int was; OnlineState o; net.state(&o); if (o.state != was) { if (o.state == ONLINE_PLAYING) ui_note("Your friend is here: they press Start to join"); else if (was == ONLINE_PLAYING) ui_note(o.message[0] ? o.message : "Your friend left"); if (s_log) s_log(2, ("online: state " + std::to_string(o.state) + " code " + o.code + " " + o.message).c_str()); was = o.state; }
    static Uint64 next; const Uint64 t = SDL_GetTicks(); if (o.state == ONLINE_PLAYING && t >= next) { next = t + 5000; char m[160]; std::snprintf(m, sizeof m, "online: ping %d ms, %d x %d, %d fps (game %.0f), %d kbit/s, %.1f ms to pack", o.ping_ms, o.width, o.height, o.fps, aurora_get_fps(), o.kbps, o.encode_ms); if (s_log) s_log(2, m); if (net.seen && s_log) { char w[160]; net.seen(w, sizeof w); if (*w) s_log(2, (std::string("online: there ") + w).c_str()); } static bool told; if (!told && net.how && s_log) { told = true; char w[400]; net.how(w, sizeof w); s_log(2, (std::string("online: picture packed by ") + w).c_str()); } } }
  else if (static bool once = false; !once) { once = true; if (std::getenv("MAGMA_HOST")) net_start(); }
  if (s_frame && s_menu_ok) ui_overlay(s_skipping);
  if (s_frame) { const Cost c(0); aurora_end_frame(); }
  s_frame = false; collect(); size(w, h); s_costs++;
  { const Cost c(1); if (!events() || !begin()) return 0; }
  if (!ui_open) return 1;
  const Uint64 t0 = SDL_GetTicksNS(); bool ok = true;                                          /* the menu: the game stands still behind it */
  if (s_audio) SDL_PauseAudioStreamDevice(s_audio); if (s_pad) SDL_RumbleGamepad(s_pad, 0, 0, 0); SDL_ShowCursor();
  if (net.paused) net.paused(1);
  while (ok && ui_open && !ui_quit) { ok = menu_frame(false, nullptr, nullptr); }
  if (net.paused) net.paused(0);
  if (s_audio) { SDL_ClearAudioStream(s_audio); SDL_ResumeAudioStreamDevice(s_audio); }
  s_paused_ms += (double)(SDL_GetTicksNS() - t0) / 1e6; return ok && !ui_quit;
}
/* called by the translator just before the picture is copied out and cleared */
VIEW_API void view_before_copy(void) {
  if (!s_frame) return;
  const Cost cost(3);
  if (net.wants && net.wants()) {                                          /* the picture for the friend, before our own menus and signs go over it */
    int waiting = 0; for (const Pending &p : s_pending) waiting += p.path.empty(); uint32_t w = 0, h = 0;
    if (waiting < 5) { uint32_t cw = 1280, ch = 720; const int kind = net.size ? net.size(&cw, &ch) : 0; aurora::gfx::readback::g_colorYuv = kind; aurora::gfx::readback::g_colorLimitWidth = cw; aurora::gfx::readback::g_colorLimitHeight = ch; AuroraGXSync(); const auto from = s_live[s_live_n++ % 6]; if (AuroraReadbackCaptureColor(from, ++s_key, &w, &h)) s_pending.push_back({"", w, h, s_key, from, SDL_GetTicks(), kind}); aurora::gfx::readback::g_colorLimitWidth = 0; aurora::gfx::readback::g_colorYuv = 0; }
  }
  if (s_shot.empty()) return;
  AuroraGXSync(); uint32_t w = 0, h = 0; if (AuroraReadbackCaptureColor(s_stream, ++s_key, &w, &h)) s_pending.push_back({s_shot, w, h, s_key, s_stream, 0});
  s_shot.clear();
}
static void read_pad(uint32_t p[7], SDL_Gamepad *g, bool keys) {
  enum { LEFT = 1, RIGHT = 2, DOWN = 4, UP = 8, Z = 0x10, R = 0x20, L = 0x40, A = 0x100, B = 0x200, X = 0x400, Y = 0x800, START = 0x1000 };
  static const uint32_t bit[] = {A, B, X, Y, Z, L, R, START, UP, DOWN, LEFT, RIGHT}; uint32_t b = 0; int v[4] = {0, 0, 0, 0}, tr[2] = {0, 0};
  if (!s_skipping && !ui_open) for (int a = A_A; a <= A_DR; a++) if (held(a, g, keys)) b |= bit[a];
  int n = 0; const bool *k = SDL_GetKeyboardState(&n); const auto key = [&](int a) { return keys && k && s_front && set.key[a] >= 0 && set.key[a] < n && k[set.key[a]] ? 1 : 0; };
  v[0] = 90 * (key(A_SR) - key(A_SL)); v[1] = 90 * (key(A_SU) - key(A_SD)); v[2] = 90 * (key(A_CR) - key(A_CL)); v[3] = 90 * (key(A_CU) - key(A_CD));
  if (g) {
    const auto stick = [&](SDL_GamepadAxis ax, SDL_GamepadAxis ay, int *o) {                    /* round dead zone; full tilt = 90, a little early, as worn sticks reach less */
      const double x = SDL_GetGamepadAxis(g, ax) / 32767.0, y = -SDL_GetGamepadAxis(g, ay) / 32767.0, r = std::sqrt(x * x + y * y), z = set.deadzone / 100.0; if (r <= z || o[0] || o[1]) return;
      const double m = std::min(1.0, (r - z) / (0.95 - z)) * 90 / r; o[0] = (int)std::lround(x * m); o[1] = (int)std::lround(y * m);
    };
    stick(SDL_GAMEPAD_AXIS_LEFTX, SDL_GAMEPAD_AXIS_LEFTY, v); stick(SDL_GAMEPAD_AXIS_RIGHTX, SDL_GAMEPAD_AXIS_RIGHTY, v + 2);
    for (int t = 0; t < 2; t++) if (set.pad[A_L + t] >= TRIGGER) tr[t] = std::max(0, SDL_GetGamepadAxis(g, (SDL_GamepadAxis)(set.pad[A_L + t] - TRIGGER)) / 129);
  }
  if (v[0] && v[1] && !g) { v[0] = v[0] * 7 / 10; v[1] = v[1] * 7 / 10; }
  if (set.invert_x) v[2] = -v[2];
  if (set.invert_y) v[3] = -v[3];
  for (int t = 0; t < 2; t++) { const uint32_t m = t ? R : L; if (b & m) { if (tr[t] < 200) { if (set.pad[A_L + t] >= TRIGGER && g && tr[t] > 30) b &= ~m; else tr[t] = 255; } } }   /* a half-pressed trigger is the analog half press */
  const auto c8 = [](int x) { return (uint32_t)std::clamp(128 + x, 28, 228); };
  p[0] = b; for (int i = 0; i < 4; i++) p[1 + i] = s_skipping || ui_open ? 128 : c8(v[i]); p[5] = (uint32_t)std::min(tr[0], 255); p[6] = (uint32_t)std::min(tr[1], 255);
}
void view_pad(uint32_t p[7]) { SDL_Gamepad *g = the_pad(); read_pad(p, g, !keys2()); }
int view_pad2(uint32_t p[7], int motor) {
  if (net.pad && net.pad(p)) { if (ui_open) { p[0] = p[5] = p[6] = 0; p[1] = p[2] = p[3] = p[4] = 128; } return 1; }                /* a friend playing online */
  SDL_Gamepad *g = pad2(); const bool k = keys2(); read_pad(p, g, k); if (!g) return k;
  static int was; static Uint64 at; const Uint64 t = SDL_GetTicks(); motor = motor && set.rumble && !ui_open; if (motor != was || (motor && t - at > 400)) { was = motor; at = t; SDL_RumbleGamepad(g, motor ? 0x6000 : 0, motor ? 0x9000 : 0, motor ? 600 : 0); }
  return 1;
}
void view_close(void) {
  if (net.stop) net.stop();
  for (int k = 0; k < 600 && s_open && !s_closed && !s_pending.empty(); k++) { if (!view_frame(s_w, s_h)) break; std::this_thread::sleep_for(std::chrono::milliseconds(5)); }   /* let screenshots arrive */
  if (s_open) { if (s_frame) aurora_end_frame(); s_open = false;
#ifdef _WIN32
    aurora::gfx::render_worker::synchronize(); aurora::gfx::shutdown_pipeline_cache();   /* keep the shaders; main ends the process without taking the GPU device down */
#else
    aurora_shutdown();
#endif
  } }
}
