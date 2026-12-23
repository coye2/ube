#include "ui.h"
#include "../third_party/qrcodegen.h"
#include <imgui_internal.h>
#include <SDL3/SDL_clipboard.h>
#include "fonts.h"
#include "name_fonts.h"
#include <SDL3/SDL_dialog.h>
#include <SDL3/SDL_keyboard.h>
#include <SDL3/SDL_misc.h>
#include <SDL3/SDL_timer.h>
#include <aurora/aurora.h>
#include <aurora/gfx.h>
#include <imgui.h>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <map>
#include <mutex>
Settings set; bool ui_open, ui_quit; int ui_capture; static std::string s_file;
static const char *ACT_ID[A_COUNT] = {"a", "b", "x", "y", "z", "l", "r", "start", "dpad_up", "dpad_down", "dpad_left", "dpad_right", "skip", "menu", "stick_up", "stick_down", "stick_left", "stick_right", "c_up", "c_down", "c_left", "c_right"};
static const char *ACT_NAME[A_COUNT] = {"A   act, confirm", "B   sword, back", "X   item", "Y   item", "Z   item", "L   target", "R   shield, grab", "Start   pause", "D-pad up", "D-pad down", "D-pad left", "D-pad right", "Skip cutscene (hold)", "Nagi menu", "Move up", "Move down", "Move left", "Move right", "Camera up", "Camera down", "Camera left", "Camera right"};
Settings::Settings() {
  const int k[A_COUNT] = {SDL_SCANCODE_SPACE, SDL_SCANCODE_LSHIFT, SDL_SCANCODE_E, SDL_SCANCODE_Q, SDL_SCANCODE_F, SDL_SCANCODE_R, SDL_SCANCODE_T, SDL_SCANCODE_RETURN, SDL_SCANCODE_I, SDL_SCANCODE_K, SDL_SCANCODE_J, SDL_SCANCODE_L, SDL_SCANCODE_TAB, SDL_SCANCODE_ESCAPE,
    SDL_SCANCODE_W, SDL_SCANCODE_S, SDL_SCANCODE_A, SDL_SCANCODE_D, SDL_SCANCODE_UP, SDL_SCANCODE_DOWN, SDL_SCANCODE_LEFT, SDL_SCANCODE_RIGHT};
  const int p[A_COUNT] = {SDL_GAMEPAD_BUTTON_SOUTH, SDL_GAMEPAD_BUTTON_WEST, SDL_GAMEPAD_BUTTON_EAST, SDL_GAMEPAD_BUTTON_NORTH, SDL_GAMEPAD_BUTTON_RIGHT_SHOULDER, TRIGGER + SDL_GAMEPAD_AXIS_LEFT_TRIGGER, TRIGGER + SDL_GAMEPAD_AXIS_RIGHT_TRIGGER, SDL_GAMEPAD_BUTTON_START,
    SDL_GAMEPAD_BUTTON_DPAD_UP, SDL_GAMEPAD_BUTTON_DPAD_DOWN, SDL_GAMEPAD_BUTTON_DPAD_LEFT, SDL_GAMEPAD_BUTTON_DPAD_RIGHT, SDL_GAMEPAD_BUTTON_LEFT_SHOULDER, SDL_GAMEPAD_BUTTON_BACK, -1, -1, -1, -1, -1, -1, -1, -1};
  for (int i = 0; i < A_COUNT; i++) { key[i] = k[i]; pad[i] = p[i]; }
}
struct Num { const char *n; int Settings::*v; int lo, hi; };
static const Num NUMS[] = {{"fullscreen", &Settings::fullscreen, 0, 1}, {"scale", &Settings::scale, 0, 8}, {"msaa", &Settings::msaa, 0, 1}, {"anisotropy", &Settings::aniso, 1, 16}, {"vsync", &Settings::vsync, 0, 1}, {"shape", &Settings::shape, 0, 2}, {"hud_edge", &Settings::hud_edge, 0, 1}, {"fps", &Settings::fps, 0, 1},
  {"volume", &Settings::volume, 0, 100}, {"quiet_background", &Settings::quiet_background, 0, 1}, {"buttons", &Settings::style, 0, 4}, {"rumble", &Settings::rumble, 0, 1}, {"deadzone", &Settings::deadzone, 0, 50}, {"invert_x", &Settings::invert_x, 0, 1}, {"invert_y", &Settings::invert_y, 0, 1},
  {"player2", &Settings::player2, 0, 1}, {"name_font", &Settings::font, 0, 7}, {"name_effect", &Settings::effect, 0, 4}, {"name_color", &Settings::color1, 0, 0xffffff}, {"name_color2", &Settings::color2, 0, 0xffffff}, {"name2_font", &Settings::font2, 0, 7}, {"name2_effect", &Settings::effect2, 0, 4}, {"name2_color", &Settings::color12, 0, 0xffffff}, {"name2_color2", &Settings::color22, 0, 0xffffff}, {"discord", &Settings::discord, 0, 1}, {"discord_join", &Settings::discord_join, 0, 1}, {"textures", &Settings::textures, 0, 1}, {"cutscenes", &Settings::cutscenes, 0, 2}, {"skip_speed", &Settings::skip_speed, 2, 16}, {"language", &Settings::language, 0, 4}};
void settings_file(const char *path) {
  s_file = path; FILE *f = std::fopen(path, "rb"); if (!f) return;
  char line[2048];
  while (std::fgets(line, sizeof line, f)) {
    line[std::strcspn(line, "\r\n")] = 0; char *eq = std::strchr(line, '='); if (!eq) continue;
    *eq = 0; const std::string k = line; const char *v = eq + 1;
    if (k == "disc") set.disc = v; if (k == "name") set.name = std::string(v).substr(0, 48); if (k == "discord_id") set.discord_id = v; if (k == "name2") set.name2 = std::string(v).substr(0, 48);
    for (const Num &n : NUMS) if (k == n.n) set.*n.v = std::clamp(std::atoi(v), n.lo, n.hi);
    for (int a = 0; a < A_COUNT; a++) { if (k == std::string("key_") + ACT_ID[a]) set.key[a] = std::clamp(std::atoi(v), -1, SDL_SCANCODE_COUNT - 1); if (k == std::string("pad_") + ACT_ID[a]) set.pad[a] = std::clamp(std::atoi(v), -1, TRIGGER + SDL_GAMEPAD_AXIS_COUNT - 1); }
  }
  std::fclose(f);
}
void settings_save() {
  if (s_file.empty()) return;
  const std::string tmp = s_file + ".new"; FILE *f = std::fopen(tmp.c_str(), "wb"); if (!f) return;
  std::fprintf(f, "disc=%s\ndiscord_id=%s\nname=%s\nname2=%s\n", set.disc.c_str(), set.discord_id.c_str(), set.name.c_str(), set.name2.c_str());
  for (const Num &n : NUMS) std::fprintf(f, "%s=%d\n", n.n, set.*n.v);
  for (int a = 0; a < A_COUNT; a++) std::fprintf(f, "key_%s=%d\npad_%s=%d\n", ACT_ID[a], set.key[a], ACT_ID[a], set.pad[a]);
  const bool ok = !std::ferror(f); std::fclose(f); if (ok) { std::remove(s_file.c_str()); std::rename(tmp.c_str(), s_file.c_str()); }
}

static bool button(const char *t, ImVec2 size = {0, 0}) { return ImGui::ButtonEx(t, size, ImGuiButtonFlags_PressedOnClick); }      /* at the press, not at the release */
static bool s_client; void ui_client() { s_client = true; }
static bool s_magma; void ui_brand(bool magma) { s_magma = magma; }
/* ---- look: a calm sea at dusk; Magma: a volcano at night ---- */
static const ImU32 FOAM = IM_COL32(236, 245, 242, 255), MIST = IM_COL32(168, 196, 198, 255), LAMP = IM_COL32(244, 184, 96, 255), DEEP = IM_COL32(10, 32, 42, 255), SHELF = IM_COL32(20, 54, 66, 235);
static ImFont *s_body, *s_title; static float U = 1;                                             /* U: one unit = 1/720 of the window's height */
static ImFont *s_fonts[8];
static const char *const FONTS[] = {"Magma", "Round", "Chunky", "Comic", "Pixel", "Script", "Sci-fi", "Spooky"}, *const EFFECTS[] = {"Plain", "Gradient", "Neon", "Toon", "Pop"};
static const float FONT_SCALE[] = {1.0f, 1.12f, 1.05f, 1.15f, 0.72f, 1.15f, 0.92f, 1.15f};
static ImU32 rgb(const uint8_t *c, int a = 255) { return IM_COL32(c[0], c[1], c[2], a); }
static uint8_t mix(int a, int b, float t) { return (uint8_t)(a + (b - a) * t); }
OnlineStyle name_style(bool mine) { const int c = mine ? set.color1 : set.color12, d = mine ? set.color2 : set.color22; return {(uint8_t)(mine ? set.font : set.font2), (uint8_t)(mine ? set.effect : set.effect2), {(uint8_t)(c >> 16), (uint8_t)(c >> 8), (uint8_t)c}, {(uint8_t)(d >> 16), (uint8_t)(d >> 8), (uint8_t)d}}; }
/* a name in its style; p = the middle of its lower edge. Returns its size */
static ImVec2 styled(ImDrawList *d, ImVec2 p, float size, const char *t, const OnlineStyle &y) {
  const int fi = y.font < 8 ? y.font : 0; ImFont *f = s_fonts[fi] ? s_fonts[fi] : s_body; size *= FONT_SCALE[fi]; const ImVec2 z = f->CalcTextSizeA(size, 1e9f, 0, t); p.x = std::floor(p.x - z.x / 2); p.y = std::floor(p.y - z.y);
  const auto ring = [&](float o, ImU32 c, int n) { for (int i = 0; i < n; i++) d->AddText(f, size, {p.x + o * std::cos(i * 6.2832f / n), p.y + o * std::sin(i * 6.2832f / n)}, c, t); };
  const auto fill = [&](const uint8_t *a, const uint8_t *b, bool down) { const int v0 = d->VtxBuffer.Size; d->AddText(f, size, p, IM_COL32_WHITE, t); ImGui::ShadeVertsLinearColorGradientKeepAlpha(d, v0, d->VtxBuffer.Size, p, down ? ImVec2{p.x, p.y + z.y} : ImVec2{p.x + z.x, p.y}, rgb(a), rgb(b)); };
  const float o = std::max(1.0f, size * 0.055f);
  switch (y.effect) {
    case 1: ring(o, IM_COL32(0, 0, 0, 200), 8); fill(y.c1, y.c2, false); break;
    case 2: { ring(o * 3.6f, rgb(y.c1, 26), 12); ring(o * 2.4f, rgb(y.c1, 44), 12); ring(o * 1.2f, rgb(y.c1, 130), 10); const uint8_t w[3] = {mix(y.c1[0], 255, 0.78f), mix(y.c1[1], 255, 0.78f), mix(y.c1[2], 255, 0.78f)}; fill(w, w, true); break; }
    case 3: { ring(o * 1.9f, IM_COL32(16, 10, 14, 255), 16); const uint8_t w[3] = {mix(y.c1[0], 255, 0.55f), mix(y.c1[1], 255, 0.55f), mix(y.c1[2], 255, 0.55f)}; fill(w, y.c1, true); break; }
    case 4: ring(o, IM_COL32(0, 0, 0, 150), 8); for (float k = 3; k > 0; k--) d->AddText(f, size, {p.x + k * o * 0.8f, p.y + k * o * 0.8f}, rgb(y.c2), t); fill(y.c1, y.c1, true); break;
    default: ring(o, IM_COL32(0, 0, 0, 200), 8); fill(y.c1, y.c1, true);
  }
  return z;
}
void ui_fonts() {
  ImGuiIO &io = ImGui::GetIO(); io.IniFilename = nullptr; io.LogFilename = nullptr; io.ConfigFlags |= ImGuiConfigFlags_NavEnableKeyboard | ImGuiConfigFlags_NavEnableGamepad;
  static const ImWchar range[] = {0x20, 0xff, 0x2010, 0x2026, 0x2190, 0x2193, 0x51ea, 0x51ea, 0}; ImFontConfig c; c.FontDataOwnedByAtlas = false; c.OversampleH = 2;
  s_body = io.Fonts->AddFontFromMemoryTTF((void *)font_body, sizeof font_body, 40, &c, range); s_title = io.Fonts->AddFontFromMemoryTTF((void *)font_title, sizeof font_title, 110, &c, range); io.FontDefault = s_body;
  { static const ImWchar latin[] = {0x20, 0xff, 0}; const struct { const unsigned char *d; int n; float size; } f[] = {{font_name_fredoka, sizeof font_name_fredoka, 52}, {font_name_lilitaone, sizeof font_name_lilitaone, 50}, {font_name_bangers, sizeof font_name_bangers, 54}, {font_name_pressstart2p, sizeof font_name_pressstart2p, 32}, {font_name_pacifico, sizeof font_name_pacifico, 56}, {font_name_orbitron, sizeof font_name_orbitron, 44}, {font_name_creepster, sizeof font_name_creepster, 54}};
    ImFontConfig q; q.FontDataOwnedByAtlas = false; q.OversampleH = 1; s_fonts[0] = s_title; for (int k = 0; k < 7; k++) s_fonts[k + 1] = s_magma ? io.Fonts->AddFontFromMemoryTTF((void *)f[k].d, f[k].n, f[k].size, &q, latin) : s_title; }
  ImGuiStyle &s = ImGui::GetStyle(); s.WindowBorderSize = 0; s.FrameBorderSize = 0; s.PopupBorderSize = 0; s.WindowRounding = 0; s.ScrollbarRounding = 6;
  const auto col = [&](ImGuiCol i, ImU32 v) { s.Colors[i] = ImGui::ColorConvertU32ToFloat4(v); };
  col(ImGuiCol_Text, FOAM); col(ImGuiCol_TextDisabled, MIST); col(ImGuiCol_WindowBg, 0); col(ImGuiCol_ChildBg, 0); col(ImGuiCol_PopupBg, IM_COL32(16, 46, 58, 250)); col(ImGuiCol_FrameBg, IM_COL32(8, 28, 37, 255)); col(ImGuiCol_FrameBgHovered, IM_COL32(18, 58, 70, 255)); col(ImGuiCol_FrameBgActive, IM_COL32(24, 72, 86, 255));
  col(ImGuiCol_Button, IM_COL32(8, 28, 37, 255)); col(ImGuiCol_ButtonHovered, IM_COL32(30, 84, 98, 255)); col(ImGuiCol_ButtonActive, IM_COL32(40, 104, 118, 255)); col(ImGuiCol_Header, IM_COL32(30, 84, 98, 255)); col(ImGuiCol_HeaderHovered, IM_COL32(36, 96, 110, 255)); col(ImGuiCol_HeaderActive, IM_COL32(40, 104, 118, 255));
  col(ImGuiCol_CheckMark, LAMP); col(ImGuiCol_SliderGrab, LAMP); col(ImGuiCol_SliderGrabActive, IM_COL32(255, 206, 130, 255)); col(ImGuiCol_NavCursor, LAMP); col(ImGuiCol_Separator, IM_COL32(60, 104, 114, 255)); col(ImGuiCol_ScrollbarBg, 0); col(ImGuiCol_ScrollbarGrab, s_magma ? IM_COL32(110, 62, 48, 255) : IM_COL32(60, 104, 114, 255));
  if (s_magma) {
    const ImU32 deep = IM_COL32(20, 13, 18, 255), mid = IM_COL32(88, 44, 38, 255), hot = IM_COL32(116, 56, 42, 255);
    col(ImGuiCol_PopupBg, IM_COL32(32, 20, 26, 250)); col(ImGuiCol_FrameBg, deep); col(ImGuiCol_FrameBgHovered, mid); col(ImGuiCol_FrameBgActive, hot); col(ImGuiCol_Button, deep); col(ImGuiCol_ButtonHovered, mid); col(ImGuiCol_ButtonActive, hot);
    col(ImGuiCol_Header, mid); col(ImGuiCol_HeaderHovered, hot); col(ImGuiCol_HeaderActive, hot); col(ImGuiCol_Separator, mid);
  }
}
static void text(ImDrawList *d, ImFont *f, float size, ImVec2 p, ImU32 c, const char *t) { d->AddText(f, size * U, p, c, t); }
static void sea(ImDrawList *d, ImVec2 s) {
  const float h = s.y * 0.58f, t = (float)(SDL_GetTicks() % 3600000) / 1000; const ImU32 sky0 = IM_COL32(14, 40, 58, 255), sky1 = IM_COL32(238, 172, 122, 255), mid = IM_COL32(86, 122, 138, 255), w0 = IM_COL32(120, 140, 140, 255), w1 = DEEP;
  d->AddRectFilledMultiColor({0, 0}, {s.x, h * 0.66f}, sky0, sky0, mid, mid); d->AddRectFilledMultiColor({0, h * 0.66f}, {s.x, h}, mid, mid, sky1, sky1);
  d->AddRectFilledMultiColor({0, h}, {s.x, h + (s.y - h) * 0.42f}, w0, w0, IM_COL32(26, 70, 84, 255), IM_COL32(26, 70, 84, 255)); d->AddRectFilledMultiColor({0, h + (s.y - h) * 0.42f}, s, IM_COL32(26, 70, 84, 255), IM_COL32(26, 70, 84, 255), w1, w1);
  const float sx = s.x * 0.74f, r = s.y * 0.052f; d->PushClipRect({0, 0}, {s.x, h}); d->AddCircleFilled({sx, h - r * 0.2f}, r * 2.1f, IM_COL32(255, 214, 150, 26), 64); d->AddCircleFilled({sx, h - r * 0.2f}, r * 1.5f, IM_COL32(255, 214, 150, 40), 64); d->AddCircleFilled({sx, h - r * 0.2f}, r, IM_COL32(255, 232, 190, 255), 64); d->PopClipRect();
  for (int i = 0; i < 26; i++) {                                                                  /* glints under the sun, slowly breathing; the sea itself stays flat */
    const float k = (i + 1) / 26.0f, y = h + (s.y - h) * k * k * 0.9f, a = 0.5f + 0.5f * std::sin(t * 0.55f + i * 1.7f), w = r * (0.35f + 2.4f * k) * (0.45f + 0.55f * a), x = sx + r * 0.7f * k * std::sin(t * 0.21f + i * 2.3f);
    d->AddRectFilled({x - w, y}, {x + w, y + std::max(1.0f, 3.2f * U * k)}, IM_COL32(255, 226, 176, (int)(150 * (1 - k * 0.75f) * (0.4f + 0.6f * a))), 3 * U);
  }
  const float bx = s.x * 0.58f + 12 * U * std::sin(t * 0.05f), by = h + 9 * U + 1.2f * U * std::sin(t * 0.6f), z = 15 * U; const ImU32 boat = IM_COL32(18, 38, 50, 255);   /* a small boat, its sail slack */
  d->AddQuadFilled({bx - z * 1.5f, by - z * 0.35f}, {bx + z * 1.7f, by - z * 0.35f}, {bx + z * 1.1f, by + z * 0.15f}, {bx - z, by + z * 0.15f}, boat); d->AddLine({bx, by - z * 0.3f}, {bx, by - z * 3.1f}, boat, 1.6f * U); d->AddTriangleFilled({bx + z * 0.12f, by - z * 3.0f}, {bx + z * 1.25f, by - z * 0.75f}, {bx + z * 0.12f, by - z * 0.75f}, IM_COL32(40, 66, 78, 255));
  d->AddLine({bx, by + z * 0.4f}, {bx + 2 * U * std::sin(t), by + z * 2.6f}, IM_COL32(18, 38, 50, 90), 1.6f * U);
}

/* Magma: the volcano of its icon at night. Points are in the icon's 1408 units. */
static const short VP[][2] = {{528, 394}, {610, 480}, {610, 525}, {552, 585}, {552, 640}, {490, 745}, {400, 900}, {270, 1040}, {184, 1056}, {335, 745}, {415, 598}, {470, 505}, {848, 398}, {888, 470}, {935, 580}, {985, 612}, {1060, 712}, {1135, 830}, {1172, 940}, {1212, 1000}, {1198, 1074}, {1050, 1000}, {960, 760}, {845, 680}, {760, 600}, {758, 508}, {812, 462}, {575, 420}, {700, 500}, {812, 422}, {758, 510}, {775, 600}, {850, 700}, {965, 775}, {1055, 975}, {985, 1100}, {1010, 1152}, {700, 1160}, {342, 1138}, {430, 1080}, {515, 1010}, {500, 890}, {485, 770}, {560, 690}, {552, 590}, {608, 520}, {575, 420}, {640, 475}, {700, 510}, {750, 482}, {722, 545}, {735, 605}, {810, 690}, {830, 745}, {905, 795}, {935, 870}, {985, 910}, {900, 900}, {800, 960}, {770, 1010}, {830, 1075}, {905, 1130}, {908, 1175}, {640, 1172}, {456, 1167}, {555, 1080}, {550, 985}, {640, 920}, {760, 880}, {780, 825}, {720, 740}, {640, 675}, {622, 615}, {650, 560}, {630, 490}, {645, 485}, {695, 522}, {740, 492}, {700, 545}, {692, 605}, {760, 665}, {785, 730}, {862, 785}, {878, 850}, {835, 915}, {745, 960}, {705, 1010}, {722, 1085}, {800, 1125}, {905, 1172}, {720, 1140}, {710, 1184}, {625, 1184}, {640, 1140}, {460, 1166}, {600, 1105}, {648, 1070}, {645, 1000}, {690, 935}, {795, 885}, {828, 840}, {820, 795}, {765, 755}, {735, 690}, {655, 635}, {652, 600}, {685, 545}, {757, 166}, {742, 250}, {755, 282}, {773, 267}, {764, 318}, {828, 298}, {795, 375}, {820, 373}, {760, 465}, {695, 524}, {620, 440}, {550, 352}, {612, 357}, {592, 274}, {645, 308}, {662, 228}, {706, 270}, {720, 375}, {763, 350}, {738, 412}, {766, 402}, {695, 524}, {622, 400}, {652, 412}, {631, 345}, {670, 372}, {672, 320}, {697, 372}, {727, 438}, {695, 524}, {673, 432}, {634, 690}, {718, 745}, {722, 800}, {688, 845}, {630, 862}, {572, 922}, {500, 880}, {438, 838}, {446, 800}, {522, 745}, {430, 866}, {498, 880}, {498, 975}, {430, 1050}, {335, 1122}, {204, 1102}, {340, 945}, {910, 878}, {1072, 990}, {1178, 1107}, {1042, 1142}, {915, 1050}, {816, 995}, {832, 945}, {498, 231}, {536, 239}, {557, 283}, {514, 268}, {830, 228}, {827, 256}, {800, 267}, {805, 240}, {857, 346}, {879, 351}, {868, 370}, {839, 368}, {583, 195}, {608, 210}, {606, 234}, {585, 224}, {490, 318}, {512, 319}, {523, 335}, {502, 336}, {876, 287}, {894, 290}, {888, 307}, {862, 310}};
static const struct { int at, n, moves; ImU32 c; } VS[] = {{0, 12, 0, IM_COL32(74, 76, 83, 255)}, {12, 15, 0, IM_COL32(74, 76, 83, 255)}, {27, 19, 0, IM_COL32(217, 64, 15, 255)}, {46, 29, 0, IM_COL32(249, 115, 22, 255)}, {75, 32, 0, IM_COL32(255, 191, 31, 255)}, {107, 16, 1, IM_COL32(249, 115, 22, 255)}, {123, 11, 1, IM_COL32(255, 191, 31, 255)}, {134, 4, 1, IM_COL32(255, 240, 166, 255)}, {138, 10, 0, IM_COL32(93, 96, 104, 255)}, {148, 7, 0, IM_COL32(93, 96, 104, 255)}, {155, 7, 0, IM_COL32(93, 96, 104, 255)}, {162, 4, 1, IM_COL32(249, 115, 22, 255)}, {166, 4, 1, IM_COL32(249, 115, 22, 255)}, {170, 4, 1, IM_COL32(249, 115, 22, 255)}, {174, 4, 1, IM_COL32(255, 191, 31, 255)}, {178, 4, 1, IM_COL32(255, 191, 31, 255)}, {182, 4, 1, IM_COL32(255, 191, 31, 255)}};
static void volcano(ImDrawList *d, ImVec2 s) {
  const float t = (float)(SDL_GetTicks() % 3600000) / 1000, k = s.y / 1100, ox = s.x * 0.70f - 700 * k, oy = s.y - 1200 * k; const ImU32 top = IM_COL32(18, 16, 24, 255), low = IM_COL32(70, 24, 22, 255);
  d->AddRectFilledMultiColor({0, 0}, s, top, top, low, low); const float g = 0.5f + 0.5f * std::sin(t * 0.9f); for (int i = 6; i > 0; i--) d->AddCircleFilled({ox + 690 * k, oy + 440 * k}, (120 + 95 * i + 14 * g) * k, IM_COL32(255, 96, 24, 9), 64);
  d->AddRectFilled({0, s.y - 62 * k}, s, IM_COL32(24, 18, 22, 255)); ImVec2 p[64];
  for (const auto &v : VS) {
    const float f = v.moves ? 1 + 0.035f * std::sin(t * 3.1f + v.at) : 1, up = v.moves && v.n < 7 ? 14 * std::sin(t * 1.3f + v.at * 0.7f) : 0;
    for (int i = 0; i < v.n && i < 64; i++) { const float x = VP[v.at + i][0], y = VP[v.at + i][1]; p[i] = {ox + x * k, oy + (v.moves ? 524 + (y - 524) * f + up : y) * k}; } d->AddConcavePolyFilled(p, v.n, v.c);
  }
  for (int i = 0; i < 22; i++) { const float a = std::fmod(t * (0.07f + 0.012f * (i % 5)) + i * 0.137f, 1.0f), x = ox + (690 + (60 + 330 * a) * std::sin(i * 2.4f + a * 1.5f)) * k, y = oy + (420 - 520 * a) * k; d->AddCircleFilled({x, y}, (4.2f - 2.6f * a) * k * 1.4f, IM_COL32(255, 150 + i % 3 * 30, 50, (int)(210 * (1 - a) * std::min(1.0f, a * 8)))); }
}

/* ---- pieces ---- */
static void name(const char *t, const char *help = nullptr) {
  ImGui::PushID(t); ImGui::TableNextRow(0, (help ? 58 : 44) * U); ImGui::TableNextColumn(); const ImVec2 p = ImGui::GetCursorScreenPos(); ImGui::Dummy({1, (help ? 50 : 36) * U}); ImDrawList *d = ImGui::GetWindowDrawList();
  text(d, s_body, 21, {p.x, p.y + 4 * U}, FOAM, t); if (help) text(d, s_body, 15, {p.x, p.y + 29 * U}, MIST, help);
  ImGui::TableNextColumn(); ImGui::SetCursorPosY(ImGui::GetCursorPosY() + (help ? 8 : 2) * U); ImGui::SetNextItemWidth(-1); ImGui::PopID();
}
static bool toggle(const char *t, int *v, const char *help = nullptr) {
  name(t, help); const float h = 28 * U, w = 54 * U; const ImVec2 p = ImGui::GetCursorScreenPos(); ImGui::PushID(t); const bool hit = ImGui::InvisibleButton("t", {w, h}, ImGuiButtonFlags_EnableNav | ImGuiButtonFlags_PressedOnClick); const bool hot = ImGui::IsItemHovered() || ImGui::IsItemFocused(); ImGui::PopID(); if (hit) *v = !*v;
  ImDrawList *d = ImGui::GetWindowDrawList(); d->AddRectFilled(p, {p.x + w, p.y + h}, *v ? LAMP : s_magma ? IM_COL32(20, 13, 18, 255) : IM_COL32(8, 28, 37, 255), h / 2); if (hot) d->AddRect({p.x - 2, p.y - 2}, {p.x + w + 2, p.y + h + 2}, FOAM, h / 2 + 2, 0, 2);
  d->AddCircleFilled({*v ? p.x + w - h / 2 : p.x + h / 2, p.y + h / 2}, h / 2 - 4 * U, *v ? DEEP : MIST); return hit;
}
static bool choice(const char *t, int *v, const char *const *items, int n, const char *help = nullptr) {
  name(t, help); ImGui::PushID(t); bool ch = false; *v = std::clamp(*v, 0, n - 1);
  if (ImGui::BeginCombo("##c", items[*v])) { for (int i = 0; i < n; i++) { if (ImGui::Selectable(items[i], i == *v)) { *v = i; ch = true; } if (i == *v) ImGui::SetItemDefaultFocus(); } ImGui::EndCombo(); }
  ImGui::PopID(); return ch;
}
static bool slider(const char *t, int *v, int lo, int hi, const char *fmt, const char *help = nullptr) { name(t, help); ImGui::PushID(t); const bool ch = ImGui::SliderInt("##s", v, lo, hi, fmt, ImGuiSliderFlags_AlwaysClamp); ImGui::PopID(); return ch; }
static bool begin_rows() { if (!ImGui::BeginTable("rows", 2, ImGuiTableFlags_SizingStretchProp)) return false; ImGui::TableSetupColumn("a", 0, 1.35f); ImGui::TableSetupColumn("b", 0, 1); return true; }
static void icon(const std::string &n, float size) { const unsigned long long t = n.empty() ? 0 : icon_texture(n); if (t) ImGui::Image((ImTextureID)t, {size * U, size * U}); else ImGui::Dummy({size * U, size * U}); }
static void para(const char *t) { ImGui::PushStyleColor(ImGuiCol_Text, MIST); ImGui::SetWindowFontScale(17.0f / 21); ImGui::TextWrapped("%s", t); ImGui::SetWindowFontScale(1); ImGui::PopStyleColor(); ImGui::Dummy({1, 6 * U}); }

/* ---- choosing the disc ---- */
static std::mutex s_lock; static std::string s_picked; static bool s_have; static std::string s_msg; static bool s_msg_ok;
static void SDLCALL picked(void *, const char *const *files, int) { if (files && files[0]) { const std::lock_guard<std::mutex> g(s_lock); s_picked = files[0]; s_have = true; } }
static void pick_disc() { static const SDL_DialogFileFilter f[] = {{"GameCube disc image", "rvz;iso;gcm;ciso"}, {"All files", "*"}}; SDL_ShowOpenFileDialog(picked, nullptr, aurora_get_window(), f, 2, nullptr, false); }
static void take_disc(int (*check)(const char *, char *, int)) {
  std::string p; { const std::lock_guard<std::mutex> g(s_lock); if (!s_have) return; s_have = false; p = s_picked; }
  char m[256] = ""; s_msg_ok = !check || check(p.c_str(), m, sizeof m); s_msg = m; if (s_msg_ok) { set.disc = p; settings_save(); }
}

/* ---- pages ---- */
enum { HOME, VIDEO, SOUND, CONTROLS, CUTSCENES, TEXTURES, GAME, ABOUT, ONLINE, NAMES, DISCORD, PAGES }; static const int ORDER[] = {ONLINE, NAMES, DISCORD, VIDEO, SOUND, CONTROLS, CUTSCENES, TEXTURES, GAME, ABOUT}; static const char *PAGE[PAGES] = {"", "Picture", "Sound", "Controls", "Cutscenes", "HD textures", "Game", "About", "Play online", "Names", "Discord"}; static int s_page = HOME; static bool s_focus = true;
void ui_open_page(int p) { s_page = std::clamp(p, 0, PAGES - 1); s_focus = true; }
static void page_video() {
  static const char *const scale[] = {"As sharp as the window", "1x   640 x 480 (original)", "2x   1280 x 960", "3x   1920 x 1440", "4x   2560 x 1920", "5x   3200 x 2400", "6x   3840 x 2880"}, *const shape[] = {"Widescreen (fills the window)", "4:3, as made", "4:3 stretched"}, *const aa[] = {"Off", "4x"}, *const an[] = {"Off", "2x", "4x", "8x", "16x"};
  bool ch = false; int a = set.aniso >= 16 ? 4 : set.aniso >= 8 ? 3 : set.aniso >= 4 ? 2 : set.aniso >= 2 ? 1 : 0; if (!begin_rows()) return;
  ch |= toggle("Full screen", &set.fullscreen, "Alt + Enter does the same"); ch |= choice("Resolution", &set.scale, scale, 7, "How many pixels the game is drawn with"); ch |= choice("Shape", &set.shape, shape, 3, "Widescreen shows more of the world to the left and right"); if (!set.shape) ch |= toggle(s_magma ? "Portraits and score at the edges" : "Hearts, buttons and map at the edges", &set.hud_edge);
  ch |= toggle("Wait for the screen (VSync)", &set.vsync, "No tearing, a little more delay"); const bool r1 = choice("Smooth edges", &set.msaa, aa, 2, "Takes effect at the next start"); if (choice("Texture sharpness at an angle", &a, an, 5, "Takes effect at the next start")) { set.aniso = 1 << a; settings_save(); }
  ch |= toggle("Show frame rate", &set.fps); ImGui::EndTable(); if (ch || r1) { apply_video(); settings_save(); }
}
static void page_sound() { if (!begin_rows()) return; bool ch = slider("Volume", &set.volume, 0, 100, "%d%%"); ch |= toggle("Silent in the background", &set.quiet_background, "No sound while another window is in front"); ImGui::EndTable(); if (ch) settings_save(); }
static void bind_cell(int a, bool pad) {
  ImGui::PushID(a * 2 + pad); const bool mine = ui_capture == (pad ? -(a + 1) : a + 1); const ImVec2 p = ImGui::GetCursorScreenPos(); const float w = 116 * U, h = 40 * U;
  if (button("##b", {w, h}) && !ui_capture) ui_capture = pad ? -(a + 1) : a + 1;
  if (mine) text(ImGui::GetWindowDrawList(), s_body, 17, {p.x + 12 * U, p.y + 9 * U}, LAMP, "Press...");
  else { const std::string g = pad ? glyph_pad(set.pad[a], current_style() == 2 ? 2 : 1) : glyph_key(set.key[a]); if (const unsigned long long t = g.empty() ? 0 : icon_texture(g)) ImGui::GetWindowDrawList()->AddImage((ImTextureID)t, {p.x + w / 2 - 18 * U, p.y + 2 * U}, {p.x + w / 2 + 18 * U, p.y + 38 * U});
    if (!pad && g == "key_other") text(ImGui::GetWindowDrawList(), s_body, 14, {p.x + 6 * U, p.y + 2 * U}, FOAM, SDL_GetScancodeName((SDL_Scancode)set.key[a])); }
  ImGui::PopID();
}
static void page_controls() {
  static const char *const style[] = {"Match what I'm using", "Xbox", "PlayStation", "Keyboard", "GameCube (original)"}; SDL_Gamepad *g = the_pad(); char line[200]; std::snprintf(line, sizeof line, "Controller: %s", g ? SDL_GetGamepadName(g) : "none connected, playing with the keyboard"); para(line);
  bool ch = false; if (begin_rows()) {
    if (choice("Button pictures in the game", &set.style, style, 5, "Changes the buttons shown in messages and on screen")) { apply_icons(); ch = true; }
    if (s_magma) ch |= toggle("Keyboard is player 2", &set.player2, "F2 does the same. A second controller joins by itself");
    ch |= toggle("Rumble", &set.rumble); ch |= slider("Stick dead zone", &set.deadzone, 0, 50, "%d%%", "Raise it if you walk without touching the stick"); ch |= toggle("Camera left / right reversed", &set.invert_x); ch |= toggle("Camera up / down reversed", &set.invert_y); ImGui::EndTable();
  }
  ImGui::Dummy({1, 10 * U});
  if (ImGui::BeginTable("bind", 3)) {
    ImGui::TableSetupColumn("a", 0, 1.6f); ImGui::TableSetupColumn("k", 0, 1); ImGui::TableSetupColumn("p", 0, 1); ImGui::TableNextRow(); ImGui::TableSetColumnIndex(1); ImGui::TextDisabled("Keyboard"); ImGui::TableNextColumn(); ImGui::TextDisabled("Controller");
    for (int a = 0; a < A_COUNT; a++) { ImGui::TableNextRow(0, 46 * U); ImGui::TableNextColumn(); ImGui::SetCursorPosY(ImGui::GetCursorPosY() + 7 * U); { static const char *const plain[] = {"A", "B", "X", "Y", "Z", "L", "R", "Start   pause"}; ImGui::TextUnformatted(s_magma && a <= A_START ? plain[a] : a == A_MENU ? "This menu" : ACT_NAME[a]); } ImGui::TableNextColumn(); bind_cell(a, false); ImGui::TableNextColumn(); if (a < A_SU) bind_cell(a, true); else ImGui::TextDisabled(a < A_CU ? "Left stick" : "Right stick"); }
    ImGui::EndTable();
  }
  ImGui::Dummy({1, 8 * U}); if (button("Put all buttons back", {260 * U, 40 * U})) { const Settings d; for (int a = 0; a < A_COUNT; a++) { set.key[a] = d.key[a]; set.pad[a] = d.pad[a]; } apply_icons(); ch = true; }
  if (ch) settings_save();
}
static void page_cutscenes() {
  static const char *const how[] = {"Play them normally", "Skip while I hold a button", "Always skip"};
  para("Skipping plays the cutscene very fast with the sound off, instead of cutting it out. The game still does everything the scene does, so nothing in the story can break, and it works for every cutscene."); if (!begin_rows()) return;
  bool ch = choice("Cutscenes", &set.cutscenes, how, 3); ch |= slider("Skipping speed", &set.skip_speed, 2, 16, "%dx", "Your PC may not reach the highest speeds"); ImGui::EndTable();
  ImGui::Dummy({1, 6 * U}); ImGui::AlignTextToFramePadding(); ImGui::TextDisabled("Button to hold:"); ImGui::SameLine(); icon(glyph_key(set.key[A_SKIP]), 40); ImGui::SameLine(); icon(glyph_pad(set.pad[A_SKIP], current_style() == 2 ? 2 : 1), 40); if (ch) settings_save();
}
static void page_textures() {
  char t[700]; const int made = texture_files(true), n = texture_files(false);
  std::snprintf(t, sizeof t, "%s\n%s", made ? (std::string("Built-in HD textures are on: ") + std::to_string(made) + " pictures, enlarged from your own disc.").c_str() : set.textures ? "The built-in HD textures have not been made yet. The setup script makes them once, from your own disc." : "HD textures are off.",
    n ? (std::string("Your own pack is used first: ") + std::to_string(n) + " pictures.").c_str() : "You can add a pack made for Dolphin too (PNG or DDS): put it into the textures folder and choose Reload. It is used in place of the built-in pictures."); para(t);
  if (begin_rows()) { if (toggle("Use HD textures", &set.textures)) { reload_textures(); settings_save(); } ImGui::EndTable(); }
  ImGui::Dummy({1, 6 * U}); if (button("Open the folder", {220 * U, 44 * U})) { std::string u = texture_folder(); std::replace(u.begin(), u.end(), '\\', '/'); SDL_OpenURL(("file:///" + u).c_str()); } ImGui::SameLine(); if (button("Reload", {140 * U, 44 * U})) reload_textures();
}
static void page_game(bool launcher) {
  static const char *const lang[] = {"English", "Deutsch", "Fran\u00e7ais", "Espa\u00f1ol", "Italiano"}; if (begin_rows()) { if (choice("Language", &set.language, lang, 5, launcher ? "European discs only" : "European discs only. Takes effect at the next start")) settings_save(); ImGui::EndTable(); }
  ImGui::Dummy({1, 8 * U}); para(set.disc.empty() ? "No disc image chosen." : ("Disc image: " + set.disc).c_str()); if (button(launcher ? "Choose another disc image" : "Choose another disc image (next start)", {420 * U, 44 * U})) pick_disc();
  if (!s_msg.empty()) { ImGui::PushStyleColor(ImGuiCol_Text, s_msg_ok ? FOAM : LAMP); ImGui::TextWrapped("%s", s_msg.c_str()); ImGui::PopStyleColor(); }
  para("Saves are on a memory card file in the saves folder. A copy from the last start is kept next to it.");
}
static void page_names() {
  static int who; static char b[2][52]; static bool loaded; if (!loaded) { loaded = true; std::snprintf(b[0], 52, "%s", set.name.c_str()); std::snprintf(b[1], 52, "%s", set.name2.c_str()); } if (s_client) who = 0;
  if (!s_client) { for (int k = 0; k < 2; k++) { if (k) ImGui::SameLine(); const bool on = who == k; if (on) ImGui::PushStyleColor(ImGuiCol_Button, IM_COL32(150, 72, 36, 255)); if (button(k ? "Player 2 on this PC" : "You", {k ? 230 * U : 110 * U, 42 * U})) who = k; if (on) ImGui::PopStyleColor(); } }
  std::string &v = who ? set.name2 : set.name; int &font = who ? set.font2 : set.font, &effect = who ? set.effect2 : set.effect, *c[2] = {who ? &set.color12 : &set.color1, who ? &set.color22 : &set.color2}; bool ch = false;
  ImGui::Dummy({1, 4 * U}); const ImVec2 p = ImGui::GetCursorScreenPos(); const float w = ImGui::GetContentRegionAvail().x - 14 * U, h = 104 * U; ImDrawList *d = ImGui::GetWindowDrawList(); d->AddRectFilledMultiColor(p, {p.x + w, p.y + h}, IM_COL32(58, 92, 132, 255), IM_COL32(58, 92, 132, 255), IM_COL32(196, 140, 112, 255), IM_COL32(196, 140, 112, 255));
  styled(d, {p.x + w / 2, p.y + 72 * U}, 42 * U, v.empty() ? "Your name" : v.c_str(), name_style(!who)); ImGui::Dummy({w, h + 6 * U});
  if (begin_rows()) {
    name("Name", nullptr); ImGui::PushID(who); if (ImGui::InputTextWithHint("##n", "Up to 16 letters", b[who], 49)) { v = b[who]; ch = true; } ImGui::PopID();
    ch |= choice("Font", &font, FONTS, 8); ch |= choice("Effect", &effect, EFFECTS, 5);
    for (int k = 0; k < 2; k++) {
      if (k && effect != 1 && effect != 4) break; name(k ? "Second colour" : "Colour"); ImGui::PushID(k + 2 * who); static const int preset[] = {0xffffff, 0xffb040, 0xff4d4d, 0xff5fa8, 0xb07cff, 0x5865f2, 0x60d6ff, 0x7be04a, 0xffe14d}; ImGui::SetCursorPosY(ImGui::GetCursorPosY() + 4 * U);
      ImGui::PushStyleVar(ImGuiStyleVar_ItemSpacing, ImVec2{5 * U, 5 * U}); for (const int q : preset) { ImGui::PushID(q); if (ImGui::ColorButton("##p", ImGui::ColorConvertU32ToFloat4(IM_COL32(q >> 16, q >> 8 & 255, q & 255, 255)), ImGuiColorEditFlags_NoTooltip | (q == *c[k] ? 0 : ImGuiColorEditFlags_NoBorder), {21 * U, 21 * U})) { *c[k] = q; ch = true; } ImGui::PopID(); ImGui::SameLine(); }
      float f[3] = {(*c[k] >> 16) / 255.0f, (*c[k] >> 8 & 255) / 255.0f, (*c[k] & 255) / 255.0f}; if (ImGui::ColorEdit3("##any", f, ImGuiColorEditFlags_NoInputs | ImGuiColorEditFlags_NoLabel)) { *c[k] = (int)(f[0] * 255 + 0.5f) << 16 | (int)(f[1] * 255 + 0.5f) << 8 | (int)(f[2] * 255 + 0.5f); ch = true; } ImGui::PopStyleVar(); ImGui::PopID();
    }
    ImGui::EndTable();
  }
  para("Names float above the players' heads on both screens. A friend who joins online brings their own name and style.");
  static bool dirty; if (ch) { dirty = true; if (net.name) { const OnlineStyle y = name_style(true); net.name(set.name.c_str(), &y); } } if (dirty && !ImGui::IsAnyItemActive()) { dirty = false; settings_save(); }
}
static void page_discord() {
  static char id[24]; static bool loaded; if (!loaded) { loaded = true; std::snprintf(id, sizeof id, "%s", set.discord_id.c_str()); }
  para("Shows in Discord that you are playing Magma, as which hero, for how long, and whether a friend is with you. Discord has to run on this PC."); if (!begin_rows()) return; bool ch = toggle("Show it in Discord", &set.discord);
  if (!s_client) ch |= toggle("Let friends join from Discord", &set.discord_join, "While you wait for a friend, everyone who sees your status gets a button to join");
  if (discord_id().empty() || !set.discord_id.empty()) { name("Application ID", "From discord.com/developers, only once"); if (ImGui::InputTextWithHint("##id", "Digits only", id, sizeof id, ImGuiInputTextFlags_CharsDecimal)) { set.discord_id = id; ch = true; } }
  ImGui::EndTable(); if (ch) settings_save();
}
static void page_online() {
  OnlineState o{}; if (net.state) net.state(&o); static bool missing; static Uint64 copied; ImDrawList *d = ImGui::GetWindowDrawList();
  if (o.joining && o.state != ONLINE_FAILED && o.state != ONLINE_OFF) {
    if (o.state != ONLINE_PLAYING) para(o.message[0] ? o.message : o.state == ONLINE_CONNECTING ? "Looking for the game..." : "Found it. Connecting to your friend...");
    else { char t[200]; std::snprintf(t, sizeof t, "You are playing as player 2 in your friend's game. In a level, press Start to join in.\n\nDelay: %d ms\nPicture: %d x %d, %d per second, %.1f Mbit/s", o.ping_ms, o.width, o.height, o.fps, o.kbps / 1000.0); para(t); }
    if (button(o.state == ONLINE_PLAYING ? "Leave the game" : "Stop", {220 * U, 46 * U})) net.stop(); return;
  }
  if (o.state == ONLINE_OFF || o.state == ONLINE_FAILED) {
    if (!s_client) para("Play together over the internet: the game runs here, and a friend joins as player 2 from their PC, with the Magma launcher or in a browser. They need no copy of the game.");
    if (o.message[0]) para(o.message); if (missing) para("The part for playing online (online.dll) is missing from the game's folder.");
    if (!s_client && button("Invite a friend", {260 * U, 50 * U})) { if (net.stop) net.stop(); missing = !net_start(); }
    if (!s_client) ImGui::Dummy({1, 22 * U}); para(s_client ? "Type the code from your friend's screen. They find it in Magma under Play online, Invite a friend." : "Or join a friend who is hosting: type the code from their screen."); if (s_client && ImGui::IsWindowAppearing()) ImGui::SetKeyboardFocusHere(); static char code[8]; ImGui::SetNextItemWidth(170 * U);
    const bool enter = ImGui::InputTextWithHint("##code", "ABC234", code, 7, ImGuiInputTextFlags_CharsUppercase | ImGuiInputTextFlags_CharsNoBlank | ImGuiInputTextFlags_EnterReturnsTrue); ImGui::SameLine();
    if ((button("Join a friend", {200 * U, 44 * U}) || enter) && std::strlen(code) == 6) missing = !net_join(code); return;
  }
  const std::string link = net_link(o.code);
  para(o.state == ONLINE_CONNECTING ? (o.message[0] ? o.message : "Getting a code...") : o.state == ONLINE_JOINING ? "Your friend is connecting..." : o.state == ONLINE_PLAYING ? "Your friend is connected. In a level, they press Start to join in." : "Send your friend the link, or this code for ube-recomp.pwr97pnmkn.workers.dev/magma. Then go back to the game: they appear by themselves.");
  if (o.state == ONLINE_WAITING || o.state == ONLINE_JOINING) {
    static std::string made; static uint8_t qr[qrcodegen_BUFFER_LEN_FOR_VERSION(10)]; static bool good;
    if (made != link) { uint8_t tmp[sizeof qr]; made = link; good = qrcodegen_encodeText(link.c_str(), tmp, qr, qrcodegen_Ecc_MEDIUM, 1, 10, qrcodegen_Mask_AUTO, true); }
    const ImVec2 p = ImGui::GetCursorScreenPos(); const float size = 250 * U; text(d, s_title, 62, {p.x + size + 34 * U, p.y + 22 * U}, LAMP, o.code); text(d, s_body, 17, {p.x + size + 36 * U, p.y + 4 * U}, MIST, "Code");
    if (good) { const int n = qrcodegen_getSize(qr); const float c = std::floor(size / (n + 8)), m = c * (n + 8); d->AddRectFilled(p, {p.x + m, p.y + m}, IM_COL32(255, 255, 255, 255), 10 * U); for (int y = 0; y < n; y++) for (int x = 0; x < n; x++) if (qrcodegen_getModule(qr, x, y)) d->AddRectFilled({p.x + (x + 4) * c, p.y + (y + 4) * c}, {p.x + (x + 5) * c, p.y + (y + 5) * c}, IM_COL32(20, 10, 10, 255)); }
    ImGui::SetCursorScreenPos({p.x + size + 34 * U, p.y + 120 * U}); if (button(copied && SDL_GetTicks() - copied < 2500 ? "Copied###copy" : "Copy the link###copy", {200 * U, 44 * U})) { SDL_SetClipboardText(link.c_str()); copied = SDL_GetTicks(); }
    ImGui::SetCursorScreenPos({p.x, p.y + size + 14 * U}); ImGui::Dummy({1, 1});
  } else if (o.state == ONLINE_PLAYING) { char t[200]; std::snprintf(t, sizeof t, "Delay between you: %d ms%s\nPicture: %d x %d, %d per second, %.1f Mbit/s upload, %.0f ms to pack", o.ping_ms, o.relayed ? " (through a relay)" : "", o.width, o.height, o.fps, o.kbps / 1000.0, o.encode_ms); para(t); }
  if (button(o.state == ONLINE_PLAYING ? "End the online game" : "Stop inviting", {240 * U, 44 * U})) net.stop();
}
static void page_about() {
  if (s_magma) {
    para("Magma is a native PC port by CoyeLabs, made by recompiling the game from your own disc. It contains no game files and is not connected to Nickelodeon, THQ or Nintendo.");
    para("Built with Aurora (MIT), Dawn (BSD), SDL (zlib), Dear ImGui (MIT), libdatachannel and libjuice (MPL 2), libsrtp and usrsctp (BSD), Mbed TLS (GPL 2 or later), libvpx and Opus (BSD), QR Code generator by Project Nayuki (MIT). The sound mixer is adapted from the Dolphin Emulator Project (GPL 2 or later). HD textures: Real-ESRGAN (BSD). Font: Zen Maru Gothic (SIL Open Font License).");
    para("Magma is free software under the GNU GPL, version 2 or later: github.com/coye2/magma"); return;
  }
  para("Nagi (\u51ea) is the calm when the wind drops. It is a native PC port made by recompiling the game from your own disc. It contains no game files and is not connected to Nintendo.");
  para("Built with Aurora (MIT), Dawn (BSD), SDL (zlib), Dear ImGui (MIT). The sound mixer is adapted from the Dolphin Emulator Project (GPL 2 or later). Function names come from the zeldaret/tww decompilation. Font: Zen Maru Gothic (SIL Open Font License).");
  para("Nagi is free software under the GNU GPL, version 2 or later: github.com/coye2/nagi");
}
static bool nav(const char *t, bool on, bool big, ImVec2 size) {
  const ImVec2 p = ImGui::GetCursorScreenPos(); ImGui::PushID(t); const bool hit = ImGui::InvisibleButton("n", size, ImGuiButtonFlags_EnableNav | ImGuiButtonFlags_PressedOnClick); const bool hot = ImGui::IsItemHovered() || ImGui::IsItemFocused(); ImGui::PopID(); ImDrawList *d = ImGui::GetWindowDrawList();
  if (big) { d->AddRectFilled(p, {p.x + size.x, p.y + size.y}, hot ? IM_COL32(255, 206, 130, 255) : LAMP, 10 * U); text(d, s_title, 27, {p.x + 24 * U, p.y + size.y / 2 - 18 * U}, DEEP, t); }
  else { if (on) d->AddRectFilled({p.x, p.y + 9 * U}, {p.x + 4 * U, p.y + size.y - 9 * U}, LAMP, 2 * U); if (hot && !on) d->AddRectFilled(p, {p.x + size.x, p.y + size.y}, IM_COL32(255, 255, 255, 22), 8 * U); text(d, s_body, 22, {p.x + 18 * U, p.y + size.y / 2 - 16 * U}, FOAM, t); }
  return hit;
}
void ui_draw(bool launcher, bool *play, int (*check)(const char *, char *, int)) {
  if (!ImGui::GetCurrentContext()) return;
  const ImVec2 s = ImGui::GetIO().DisplaySize; U = std::min(s.y / 720, s.x / 960); ImDrawList *bg = ImGui::GetBackgroundDrawList(); take_disc(check);
  if (launcher && s_magma) { volcano(bg, s); bg->AddRectFilledMultiColor({0, 0}, {400 * U, s.y}, IM_COL32(10, 8, 12, 215), IM_COL32(10, 8, 12, 0), IM_COL32(10, 8, 12, 0), IM_COL32(10, 8, 12, 215)); } else if (launcher) { sea(bg, s); bg->AddRectFilledMultiColor({0, 0}, {330 * U, s.y}, IM_COL32(8, 28, 38, 190), IM_COL32(8, 28, 38, 0), IM_COL32(8, 28, 38, 0), IM_COL32(8, 28, 38, 190)); } else bg->AddRectFilled({0, 0}, s, s_magma ? IM_COL32(18, 8, 10, 170) : IM_COL32(6, 22, 30, 170));
  ImGuiStyle &st = ImGui::GetStyle(); st.FramePadding = {12 * U, 8 * U}; st.FrameRounding = 8 * U; st.PopupRounding = 8 * U; st.GrabRounding = 6 * U; st.GrabMinSize = 18 * U; st.ItemSpacing = {10 * U, 6 * U}; st.CellPadding = {6 * U, 3 * U}; st.ScrollbarSize = 12 * U; st.WindowPadding = {0, 0}; ImGui::GetIO().FontGlobalScale = 21 * U / 40;
  ImGui::SetNextWindowPos({0, 0}); ImGui::SetNextWindowSize(s); ImGui::Begin("nagi", nullptr, ImGuiWindowFlags_NoDecoration | ImGuiWindowFlags_NoBackground | ImGuiWindowFlags_NoSavedSettings | ImGuiWindowFlags_NoBringToFrontOnFocus);
  const float left = 48 * U, colw = 236 * U; ImDrawList *d = ImGui::GetWindowDrawList();
  text(d, s_title, 78, {left - 3 * U, 34 * U}, FOAM, s_magma ? "Magma" : "Nagi"); if (!s_magma) text(d, s_title, 34, {left + 122 * U, 72 * U}, LAMP, "\u51ea");
  ImGui::SetCursorPos({left, (s_magma ? 150 : 168) * U}); ImGui::BeginChild("nav", {colw, s.y - (s_magma ? 176 : 190) * U}, ImGuiChildFlags_NavFlattened);
  const bool ready = !launcher || !set.disc.empty() || s_client; if (s_focus) { ImGui::SetKeyboardFocusHere(); s_focus = false; }
  if (nav(!ready ? "Choose disc" : s_client && launcher ? "Join a friend" : launcher ? "Play" : "Resume", false, true, {colw, 62 * U})) { if (s_client && launcher) s_page = ONLINE; else if (!ready) pick_disc(); else if (launcher) *play = true; else ui_open = false; }
  ImGui::Dummy({1, 6 * U}); for (const int i : ORDER) if (!(s_magma ? i == CUTSCENES : i >= ONLINE) && !(s_client && (i == TEXTURES || i == GAME || (launcher && i == ONLINE))) && nav(PAGE[i], s_page == i, false, {colw, (s_magma ? 38 : 42) * U})) s_page = s_page == i ? HOME : i;
  if (nav("Quit", false, false, {colw, (s_magma ? 38 : 42) * U})) ui_quit = true;
  ImGui::EndChild();
  if (s_page != HOME) {
    const float x = left + colw + 34 * U, w = std::min(s.x - x - 40 * U, 720 * U); const ImVec2 a{x, 44 * U}, b{x + w, s.y - 40 * U}; d->AddRectFilled(a, b, s_magma ? IM_COL32(38, 24, 30, 244) : SHELF, 16 * U); text(d, s_title, 34, {a.x + 30 * U, a.y + 16 * U}, FOAM, PAGE[s_page]);
    ImGui::SetCursorPos({a.x + 30 * U, a.y + 78 * U}); ImGui::BeginChild(PAGE[s_page], {w - 48 * U, b.y - a.y - 98 * U}, ImGuiChildFlags_NavFlattened); ImGui::SetWindowFontScale(1);
    switch (s_page) { case VIDEO: page_video(); break; case SOUND: page_sound(); break; case CONTROLS: page_controls(); break; case CUTSCENES: page_cutscenes(); break; case TEXTURES: page_textures(); break; case GAME: page_game(launcher); break; case ONLINE: page_online(); break; case NAMES: page_names(); break; case DISCORD: page_discord(); break; default: page_about(); }
    ImGui::EndChild();
  } else if (!ready || !s_msg.empty()) {
    const ImVec2 p{left + colw + 40 * U, 178 * U}; const char *t = !s_msg.empty() ? s_msg.c_str() : s_magma ? "Pick your own copy of the game (.rvz, .iso or .ciso)." : "Pick your own copy of The Wind Waker (.rvz, .iso or .ciso)."; d->AddText(s_body, 20 * U, p, s_msg.empty() || s_msg_ok ? FOAM : LAMP, t, nullptr, s.x - p.x - 40 * U);
  }
  ImGui::End();
  if (!ui_capture && ImGui::IsKeyPressed(ImGuiKey_GamepadFaceRight, false)) { if (s_page != HOME) { s_page = HOME; s_focus = true; } else if (!launcher) ui_open = false; }
}
void ui_picture(unsigned long long t, float zoom, float aspect) {
  const ImVec2 s = ImGui::GetIO().DisplaySize; const float h = std::min(s.y * std::max(zoom, 1.0f), s.x / aspect), w = h * aspect; ImDrawList *d = ImGui::GetBackgroundDrawList();
  d->AddRectFilled({0, 0}, s, IM_COL32(0, 0, 0, 255)); d->AddImage((ImTextureID)t, {(s.x - w) / 2, (s.y - h) / 2}, {(s.x + w) / 2, (s.y + h) / 2});
}
bool ui_splash(unsigned long long t, float aspect, double at, bool cut) {
  static const double IN = 0.6, HOLD = 1.7, OUT = 0.6; static double gone; static bool leaving; if (at < 0.02) leaving = false;
  if (!leaving && (at > IN + HOLD || (cut && at > 0.3))) { leaving = true; gone = at; }
  const double k = leaving ? 1 - (at - gone) / OUT : at / IN; if (leaving && k <= 0) return false;
  const float a = (float)std::clamp(k, 0.0, 1.0), e = a * a * (3 - 2 * a), z = 1.0f + 0.012f * (float)at; const ImVec2 s = ImGui::GetIO().DisplaySize; ImDrawList *d = ImGui::GetForegroundDrawList();
  float h = std::max(s.y, s.x / aspect); if (h > s.y * 1.35f) h = s.y * 1.35f;                     /* fills the window; very wide ones get black sides */
  h *= z; const float w = h * aspect; d->AddRectFilled({0, 0}, s, IM_COL32(0, 0, 0, 255)); d->AddImage((ImTextureID)t, {(s.x - w) / 2, (s.y - h) / 2}, {(s.x + w) / 2, (s.y + h) / 2}, {0, 0}, {1, 1}, IM_COL32(255, 255, 255, (int)(255 * e)));
  return true;
}
void ui_names(const OnlineTags &t, float aspect) {
  if (!ImGui::GetCurrentContext() || !s_body) return; const ImVec2 s = ImGui::GetIO().DisplaySize; const float u = std::min(s.y / 720, s.x / 960), h = std::min(s.y, s.x / aspect), w = h * aspect; ImDrawList *d = ImGui::GetBackgroundDrawList();
  for (int k = 0; k < 2; k++) {
    if (!t.on[k] || !t.name[k][0]) continue; const float size = 30 * u; ImFont *f = s_fonts[t.style[k].font < 8 ? t.style[k].font : 0]; const ImVec2 z = (f ? f : s_body)->CalcTextSizeA(size * FONT_SCALE[t.style[k].font & 7], 1e9f, 0, t.name[k]); ImVec2 p{s.x / 2 + t.x[k] * w / 2, s.y / 2 + t.y[k] * h / 2 - 14 * u};
    p.x = std::clamp(p.x, z.x / 2 + 8 * u, std::max(z.x / 2 + 8 * u, s.x - z.x / 2 - 8 * u)); p.y = std::clamp(p.y, z.y + 6 * u, s.y - 6 * u); styled(d, p, size, t.name[k], t.style[k]);
    d->AddTriangleFilled({p.x - 5 * u, p.y + 2 * u}, {p.x + 5 * u, p.y + 2 * u}, {p.x, p.y + 8 * u}, rgb(t.style[k].c1));
  }
}
static std::string s_note; static Uint64 s_note_at;
void ui_note(const char *t) { s_note = t; s_note_at = SDL_GetTicks(); }
void ui_overlay(bool skipping) {
  const Uint64 since = SDL_GetTicks() - s_note_at; const bool note = !s_note.empty() && since < 4000;
  if (!ImGui::GetCurrentContext() || (!skipping && !set.fps && !note)) return;
  const ImVec2 s = ImGui::GetIO().DisplaySize; U = std::min(s.y / 720, s.x / 960); ImDrawList *d = ImGui::GetForegroundDrawList();
  if (note) { const float a = std::min(1.0f, (4000 - since) / 500.0f); const ImVec2 z = s_body->CalcTextSizeA(20 * U, 1e9f, 0, s_note.c_str()); const ImVec2 p{(s.x - z.x) / 2, s.y - 86 * U}; d->AddRectFilled({p.x - 20 * U, p.y - 9 * U}, {p.x + z.x + 20 * U, p.y + z.y + 9 * U}, IM_COL32(10, 20, 30, (int)(215 * a)), 20 * U); d->AddText(s_body, 20 * U, p, IM_COL32(255, 255, 255, (int)(255 * a)), s_note.c_str()); }
  if (set.fps) { char t[32]; std::snprintf(t, sizeof t, "%.0f fps", aurora_get_fps()); text(d, s_body, 18, {13 * U, 9 * U}, IM_COL32(0, 0, 0, 160), t); text(d, s_body, 18, {12 * U, 8 * U}, FOAM, t); }
  if (skipping) { const ImVec2 p{s.x - 150 * U, s.y - 58 * U}; d->AddRectFilled(p, {p.x + 130 * U, p.y + 38 * U}, IM_COL32(10, 32, 42, 200), 19 * U); for (int i = 0; i < 2; i++) { const float x = p.x + (18 + 11 * i) * U; d->AddTriangleFilled({x, p.y + 11 * U}, {x + 11 * U, p.y + 19 * U}, {x, p.y + 27 * U}, LAMP); } text(d, s_body, 18, {p.x + 50 * U, p.y + 7 * U}, FOAM, "Skipping"); }
}
bool ui_key(int sc) { if (ui_capture <= 0) { if (ui_capture < 0 && sc == SDL_SCANCODE_ESCAPE) { ui_capture = 0; return true; } return false; } set.key[ui_capture - 1] = sc; ui_capture = 0; apply_icons(); settings_save(); return true; }
bool ui_button(int code) { if (ui_capture >= 0) return false; set.pad[-ui_capture - 1] = code; ui_capture = 0; apply_icons(); settings_save(); return true; }
