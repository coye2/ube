#include "ui.h"
#include "fonts.h"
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
  {"textures", &Settings::textures, 0, 1}, {"cutscenes", &Settings::cutscenes, 0, 2}, {"skip_speed", &Settings::skip_speed, 2, 16}, {"language", &Settings::language, 0, 4}};
void settings_file(const char *path) {
  s_file = path; FILE *f = std::fopen(path, "rb"); if (!f) return;
  char line[2048];
  while (std::fgets(line, sizeof line, f)) {
    line[std::strcspn(line, "\r\n")] = 0; char *eq = std::strchr(line, '='); if (!eq) continue;
    *eq = 0; const std::string k = line; const char *v = eq + 1;
    if (k == "disc") set.disc = v;
    for (const Num &n : NUMS) if (k == n.n) set.*n.v = std::clamp(std::atoi(v), n.lo, n.hi);
    for (int a = 0; a < A_COUNT; a++) { if (k == std::string("key_") + ACT_ID[a]) set.key[a] = std::clamp(std::atoi(v), -1, SDL_SCANCODE_COUNT - 1); if (k == std::string("pad_") + ACT_ID[a]) set.pad[a] = std::clamp(std::atoi(v), -1, TRIGGER + SDL_GAMEPAD_AXIS_COUNT - 1); }
  }
  std::fclose(f);
}
void settings_save() {
  if (s_file.empty()) return;
  const std::string tmp = s_file + ".new"; FILE *f = std::fopen(tmp.c_str(), "wb"); if (!f) return;
  std::fprintf(f, "disc=%s\n", set.disc.c_str());
  for (const Num &n : NUMS) std::fprintf(f, "%s=%d\n", n.n, set.*n.v);
  for (int a = 0; a < A_COUNT; a++) std::fprintf(f, "key_%s=%d\npad_%s=%d\n", ACT_ID[a], set.key[a], ACT_ID[a], set.pad[a]);
  const bool ok = !std::ferror(f); std::fclose(f); if (ok) { std::remove(s_file.c_str()); std::rename(tmp.c_str(), s_file.c_str()); }
}

/* ---- look: a calm sea at dusk ---- */
static const ImU32 FOAM = IM_COL32(236, 245, 242, 255), MIST = IM_COL32(168, 196, 198, 255), LAMP = IM_COL32(244, 184, 96, 255), DEEP = IM_COL32(10, 32, 42, 255), SHELF = IM_COL32(20, 54, 66, 235);
static ImFont *s_body, *s_title; static float U = 1;                                             /* U: one unit = 1/720 of the window's height */
void ui_fonts() {
  ImGuiIO &io = ImGui::GetIO(); io.IniFilename = nullptr; io.LogFilename = nullptr; io.ConfigFlags |= ImGuiConfigFlags_NavEnableKeyboard | ImGuiConfigFlags_NavEnableGamepad;
  static const ImWchar range[] = {0x20, 0xff, 0x2010, 0x2026, 0x2190, 0x2193, 0x51ea, 0x51ea, 0}; ImFontConfig c; c.FontDataOwnedByAtlas = false; c.OversampleH = 2;
  s_body = io.Fonts->AddFontFromMemoryTTF((void *)font_body, sizeof font_body, 40, &c, range); s_title = io.Fonts->AddFontFromMemoryTTF((void *)font_title, sizeof font_title, 110, &c, range); io.FontDefault = s_body;
  ImGuiStyle &s = ImGui::GetStyle(); s.WindowBorderSize = 0; s.FrameBorderSize = 0; s.PopupBorderSize = 0; s.WindowRounding = 0; s.ScrollbarRounding = 6;
  const auto col = [&](ImGuiCol i, ImU32 v) { s.Colors[i] = ImGui::ColorConvertU32ToFloat4(v); };
  col(ImGuiCol_Text, FOAM); col(ImGuiCol_TextDisabled, MIST); col(ImGuiCol_WindowBg, 0); col(ImGuiCol_ChildBg, 0); col(ImGuiCol_PopupBg, IM_COL32(16, 46, 58, 250)); col(ImGuiCol_FrameBg, IM_COL32(8, 28, 37, 255)); col(ImGuiCol_FrameBgHovered, IM_COL32(18, 58, 70, 255)); col(ImGuiCol_FrameBgActive, IM_COL32(24, 72, 86, 255));
  col(ImGuiCol_Button, IM_COL32(8, 28, 37, 255)); col(ImGuiCol_ButtonHovered, IM_COL32(30, 84, 98, 255)); col(ImGuiCol_ButtonActive, IM_COL32(40, 104, 118, 255)); col(ImGuiCol_Header, IM_COL32(30, 84, 98, 255)); col(ImGuiCol_HeaderHovered, IM_COL32(36, 96, 110, 255)); col(ImGuiCol_HeaderActive, IM_COL32(40, 104, 118, 255));
  col(ImGuiCol_CheckMark, LAMP); col(ImGuiCol_SliderGrab, LAMP); col(ImGuiCol_SliderGrabActive, IM_COL32(255, 206, 130, 255)); col(ImGuiCol_NavCursor, LAMP); col(ImGuiCol_Separator, IM_COL32(60, 104, 114, 255)); col(ImGuiCol_ScrollbarBg, 0); col(ImGuiCol_ScrollbarGrab, IM_COL32(60, 104, 114, 255));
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

/* ---- pieces ---- */
static void name(const char *t, const char *help = nullptr) {
  ImGui::PushID(t); ImGui::TableNextRow(0, (help ? 58 : 44) * U); ImGui::TableNextColumn(); const ImVec2 p = ImGui::GetCursorScreenPos(); ImGui::Dummy({1, (help ? 50 : 36) * U}); ImDrawList *d = ImGui::GetWindowDrawList();
  text(d, s_body, 21, {p.x, p.y + 4 * U}, FOAM, t); if (help) text(d, s_body, 15, {p.x, p.y + 29 * U}, MIST, help);
  ImGui::TableNextColumn(); ImGui::SetCursorPosY(ImGui::GetCursorPosY() + (help ? 8 : 2) * U); ImGui::SetNextItemWidth(-1); ImGui::PopID();
}
static bool toggle(const char *t, int *v, const char *help = nullptr) {
  name(t, help); const float h = 28 * U, w = 54 * U; const ImVec2 p = ImGui::GetCursorScreenPos(); ImGui::PushID(t); const bool hit = ImGui::InvisibleButton("t", {w, h}, ImGuiButtonFlags_EnableNav); const bool hot = ImGui::IsItemHovered() || ImGui::IsItemFocused(); ImGui::PopID(); if (hit) *v = !*v;
  ImDrawList *d = ImGui::GetWindowDrawList(); d->AddRectFilled(p, {p.x + w, p.y + h}, *v ? LAMP : IM_COL32(8, 28, 37, 255), h / 2); if (hot) d->AddRect({p.x - 2, p.y - 2}, {p.x + w + 2, p.y + h + 2}, FOAM, h / 2 + 2, 0, 2);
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
enum { HOME, VIDEO, SOUND, CONTROLS, CUTSCENES, TEXTURES, GAME, ABOUT, PAGES }; static const char *PAGE[PAGES] = {"", "Picture", "Sound", "Controls", "Cutscenes", "HD textures", "Game", "About"}; static int s_page = HOME; static bool s_focus = true;
void ui_open_page(int p) { s_page = std::clamp(p, 0, PAGES - 1); s_focus = true; }
static void page_video() {
  static const char *const scale[] = {"As sharp as the window", "1x   640 x 480 (original)", "2x   1280 x 960", "3x   1920 x 1440", "4x   2560 x 1920", "5x   3200 x 2400", "6x   3840 x 2880"}, *const shape[] = {"Widescreen (fills the window)", "4:3, as made", "4:3 stretched"}, *const aa[] = {"Off", "4x"}, *const an[] = {"Off", "2x", "4x", "8x", "16x"};
  bool ch = false; int a = set.aniso >= 16 ? 4 : set.aniso >= 8 ? 3 : set.aniso >= 4 ? 2 : set.aniso >= 2 ? 1 : 0; if (!begin_rows()) return;
  ch |= toggle("Full screen", &set.fullscreen, "Alt + Enter does the same"); ch |= choice("Resolution", &set.scale, scale, 7, "How many pixels the game is drawn with"); ch |= choice("Shape", &set.shape, shape, 3, "Widescreen shows more of the world to the left and right"); if (!set.shape) ch |= toggle("Hearts, buttons and map at the edges", &set.hud_edge);
  ch |= toggle("Wait for the screen (VSync)", &set.vsync, "No tearing, a little more delay"); const bool r1 = choice("Smooth edges", &set.msaa, aa, 2, "Takes effect the next time you start Nagi"); if (choice("Texture sharpness at an angle", &a, an, 5, "Takes effect the next time you start Nagi")) { set.aniso = 1 << a; settings_save(); }
  ch |= toggle("Show frame rate", &set.fps); ImGui::EndTable(); if (ch || r1) { apply_video(); settings_save(); }
}
static void page_sound() { if (!begin_rows()) return; bool ch = slider("Volume", &set.volume, 0, 100, "%d%%"); ch |= toggle("Silent in the background", &set.quiet_background, "No sound while another window is in front"); ImGui::EndTable(); if (ch) settings_save(); }
static void bind_cell(int a, bool pad) {
  ImGui::PushID(a * 2 + pad); const bool mine = ui_capture == (pad ? -(a + 1) : a + 1); const ImVec2 p = ImGui::GetCursorScreenPos(); const float w = 116 * U, h = 40 * U;
  if (ImGui::Button("##b", {w, h}) && !ui_capture) ui_capture = pad ? -(a + 1) : a + 1;
  if (mine) text(ImGui::GetWindowDrawList(), s_body, 17, {p.x + 12 * U, p.y + 9 * U}, LAMP, "Press...");
  else { const std::string g = pad ? glyph_pad(set.pad[a], current_style() == 2 ? 2 : 1) : glyph_key(set.key[a]); if (const unsigned long long t = g.empty() ? 0 : icon_texture(g)) ImGui::GetWindowDrawList()->AddImage((ImTextureID)t, {p.x + w / 2 - 18 * U, p.y + 2 * U}, {p.x + w / 2 + 18 * U, p.y + 38 * U});
    if (!pad && g == "key_other") text(ImGui::GetWindowDrawList(), s_body, 14, {p.x + 6 * U, p.y + 2 * U}, FOAM, SDL_GetScancodeName((SDL_Scancode)set.key[a])); }
  ImGui::PopID();
}
static void page_controls() {
  static const char *const style[] = {"Match what I'm using", "Xbox", "PlayStation", "Keyboard", "GameCube (original)"}; SDL_Gamepad *g = the_pad(); char line[200]; std::snprintf(line, sizeof line, "Controller: %s", g ? SDL_GetGamepadName(g) : "none connected, playing with the keyboard"); para(line);
  bool ch = false; if (begin_rows()) {
    if (choice("Button pictures in the game", &set.style, style, 5, "Changes the buttons shown in messages and on screen")) { apply_icons(); ch = true; }
    ch |= toggle("Rumble", &set.rumble); ch |= slider("Stick dead zone", &set.deadzone, 0, 50, "%d%%", "Raise it if Link walks by himself"); ch |= toggle("Camera left / right reversed", &set.invert_x); ch |= toggle("Camera up / down reversed", &set.invert_y); ImGui::EndTable();
  }
  ImGui::Dummy({1, 10 * U});
  if (ImGui::BeginTable("bind", 3)) {
    ImGui::TableSetupColumn("a", 0, 1.6f); ImGui::TableSetupColumn("k", 0, 1); ImGui::TableSetupColumn("p", 0, 1); ImGui::TableNextRow(); ImGui::TableSetColumnIndex(1); ImGui::TextDisabled("Keyboard"); ImGui::TableNextColumn(); ImGui::TextDisabled("Controller");
    for (int a = 0; a < A_COUNT; a++) { ImGui::TableNextRow(0, 46 * U); ImGui::TableNextColumn(); ImGui::SetCursorPosY(ImGui::GetCursorPosY() + 7 * U); ImGui::TextUnformatted(ACT_NAME[a]); ImGui::TableNextColumn(); bind_cell(a, false); ImGui::TableNextColumn(); if (a < A_SU) bind_cell(a, true); else ImGui::TextDisabled(a < A_CU ? "Left stick" : "Right stick"); }
    ImGui::EndTable();
  }
  ImGui::Dummy({1, 8 * U}); if (ImGui::Button("Put all buttons back", {260 * U, 40 * U})) { const Settings d; for (int a = 0; a < A_COUNT; a++) { set.key[a] = d.key[a]; set.pad[a] = d.pad[a]; } apply_icons(); ch = true; }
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
  ImGui::Dummy({1, 6 * U}); if (ImGui::Button("Open the folder", {220 * U, 44 * U})) { std::string u = texture_folder(); std::replace(u.begin(), u.end(), '\\', '/'); SDL_OpenURL(("file:///" + u).c_str()); } ImGui::SameLine(); if (ImGui::Button("Reload", {140 * U, 44 * U})) reload_textures();
}
static void page_game(bool launcher) {
  static const char *const lang[] = {"English", "Deutsch", "Fran\u00e7ais", "Espa\u00f1ol", "Italiano"}; if (begin_rows()) { if (choice("Language", &set.language, lang, 5, launcher ? "European discs only" : "European discs only. Takes effect the next time you start Nagi")) settings_save(); ImGui::EndTable(); }
  ImGui::Dummy({1, 8 * U}); para(set.disc.empty() ? "No disc image chosen." : ("Disc image: " + set.disc).c_str()); if (ImGui::Button(launcher ? "Choose another disc image" : "Choose another disc image (next start)", {420 * U, 44 * U})) pick_disc();
  if (!s_msg.empty()) { ImGui::PushStyleColor(ImGuiCol_Text, s_msg_ok ? FOAM : LAMP); ImGui::TextWrapped("%s", s_msg.c_str()); ImGui::PopStyleColor(); }
  para("Saves are on a memory card file in the saves folder. A copy from the last start is kept next to it.");
}
static void page_about() {
  para("Nagi (\u51ea) is the calm when the wind drops. It is a native PC port made by recompiling the game from your own disc. It contains no game files and is not connected to Nintendo.");
  para("Built with Aurora (MIT), Dawn (BSD), SDL (zlib), Dear ImGui (MIT). The sound mixer is adapted from the Dolphin Emulator Project (GPL 2 or later). Function names come from the zeldaret/tww decompilation. Font: Zen Maru Gothic (SIL Open Font License).");
  para("Nagi is free software under the GNU GPL, version 2 or later: github.com/coye2/nagi");
}
static bool nav(const char *t, bool on, bool big, ImVec2 size) {
  const ImVec2 p = ImGui::GetCursorScreenPos(); ImGui::PushID(t); const bool hit = ImGui::InvisibleButton("n", size, ImGuiButtonFlags_EnableNav); const bool hot = ImGui::IsItemHovered() || ImGui::IsItemFocused(); ImGui::PopID(); ImDrawList *d = ImGui::GetWindowDrawList();
  if (big) { d->AddRectFilled(p, {p.x + size.x, p.y + size.y}, hot ? IM_COL32(255, 206, 130, 255) : LAMP, 10 * U); text(d, s_title, 27, {p.x + 24 * U, p.y + size.y / 2 - 18 * U}, DEEP, t); }
  else { if (on) d->AddRectFilled({p.x, p.y + 9 * U}, {p.x + 4 * U, p.y + size.y - 9 * U}, LAMP, 2 * U); if (hot && !on) d->AddRectFilled(p, {p.x + size.x, p.y + size.y}, IM_COL32(255, 255, 255, 22), 8 * U); text(d, s_body, 22, {p.x + 18 * U, p.y + size.y / 2 - 16 * U}, FOAM, t); }
  return hit;
}
void ui_draw(bool launcher, bool *play, int (*check)(const char *, char *, int)) {
  if (!ImGui::GetCurrentContext()) return;
  const ImVec2 s = ImGui::GetIO().DisplaySize; U = std::min(s.y / 720, s.x / 960); ImDrawList *bg = ImGui::GetBackgroundDrawList(); take_disc(check);
  if (launcher) { sea(bg, s); bg->AddRectFilledMultiColor({0, 0}, {330 * U, s.y}, IM_COL32(8, 28, 38, 190), IM_COL32(8, 28, 38, 0), IM_COL32(8, 28, 38, 0), IM_COL32(8, 28, 38, 190)); } else bg->AddRectFilled({0, 0}, s, IM_COL32(6, 22, 30, 170));
  ImGuiStyle &st = ImGui::GetStyle(); st.FramePadding = {12 * U, 8 * U}; st.FrameRounding = 8 * U; st.PopupRounding = 8 * U; st.GrabRounding = 6 * U; st.GrabMinSize = 18 * U; st.ItemSpacing = {10 * U, 6 * U}; st.CellPadding = {6 * U, 3 * U}; st.ScrollbarSize = 12 * U; st.WindowPadding = {0, 0}; ImGui::GetIO().FontGlobalScale = 21 * U / 40;
  ImGui::SetNextWindowPos({0, 0}); ImGui::SetNextWindowSize(s); ImGui::Begin("nagi", nullptr, ImGuiWindowFlags_NoDecoration | ImGuiWindowFlags_NoBackground | ImGuiWindowFlags_NoSavedSettings | ImGuiWindowFlags_NoBringToFrontOnFocus);
  const float left = 48 * U, colw = 236 * U; ImDrawList *d = ImGui::GetWindowDrawList();
  text(d, s_title, 78, {left - 3 * U, 34 * U}, FOAM, "Nagi"); text(d, s_title, 34, {left + 122 * U, 72 * U}, LAMP, "\u51ea");
  ImGui::SetCursorPos({left, 168 * U}); ImGui::BeginChild("nav", {colw, s.y - 190 * U}, ImGuiChildFlags_NavFlattened);
  const bool ready = !launcher || !set.disc.empty(); if (s_focus) { ImGui::SetKeyboardFocusHere(); s_focus = false; }
  if (nav(!ready ? "Choose disc" : launcher ? "Play" : "Resume", false, true, {colw, 62 * U})) { if (!ready) pick_disc(); else if (launcher) *play = true; else ui_open = false; }
  ImGui::Dummy({1, 6 * U}); for (int i = 1; i < PAGES; i++) if (nav(PAGE[i], s_page == i, false, {colw, 42 * U})) s_page = s_page == i ? HOME : i;
  if (nav("Quit", false, false, {colw, 42 * U})) ui_quit = true;
  ImGui::EndChild();
  if (s_page != HOME) {
    const float x = left + colw + 34 * U, w = std::min(s.x - x - 40 * U, 720 * U); const ImVec2 a{x, 44 * U}, b{x + w, s.y - 40 * U}; d->AddRectFilled(a, b, SHELF, 16 * U); text(d, s_title, 34, {a.x + 30 * U, a.y + 16 * U}, FOAM, PAGE[s_page]);
    ImGui::SetCursorPos({a.x + 30 * U, a.y + 78 * U}); ImGui::BeginChild(PAGE[s_page], {w - 48 * U, b.y - a.y - 98 * U}, ImGuiChildFlags_NavFlattened); ImGui::SetWindowFontScale(1);
    switch (s_page) { case VIDEO: page_video(); break; case SOUND: page_sound(); break; case CONTROLS: page_controls(); break; case CUTSCENES: page_cutscenes(); break; case TEXTURES: page_textures(); break; case GAME: page_game(launcher); break; default: page_about(); }
    ImGui::EndChild();
  } else if (!ready || !s_msg.empty()) {
    const ImVec2 p{left + colw + 40 * U, 178 * U}; const char *t = !s_msg.empty() ? s_msg.c_str() : "Pick your own copy of The Wind Waker (.rvz, .iso or .ciso)."; d->AddText(s_body, 20 * U, p, s_msg.empty() || s_msg_ok ? FOAM : LAMP, t, nullptr, s.x - p.x - 40 * U);
  }
  ImGui::End();
  if (!ui_capture && ImGui::IsKeyPressed(ImGuiKey_GamepadFaceRight, false)) { if (s_page != HOME) { s_page = HOME; s_focus = true; } else if (!launcher) ui_open = false; }
}
void ui_picture(unsigned long long t) {
  const ImVec2 s = ImGui::GetIO().DisplaySize; const float h = std::min(s.y, s.x * 0.75f), w = h / 0.75f; ImDrawList *d = ImGui::GetBackgroundDrawList();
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
void ui_overlay(bool skipping) {
  if (!ImGui::GetCurrentContext() || (!skipping && !set.fps)) return;
  const ImVec2 s = ImGui::GetIO().DisplaySize; U = std::min(s.y / 720, s.x / 960); ImDrawList *d = ImGui::GetForegroundDrawList();
  if (set.fps) { char t[32]; std::snprintf(t, sizeof t, "%.0f fps", aurora_get_fps()); text(d, s_body, 18, {13 * U, 9 * U}, IM_COL32(0, 0, 0, 160), t); text(d, s_body, 18, {12 * U, 8 * U}, FOAM, t); }
  if (skipping) { const ImVec2 p{s.x - 150 * U, s.y - 58 * U}; d->AddRectFilled(p, {p.x + 130 * U, p.y + 38 * U}, IM_COL32(10, 32, 42, 200), 19 * U); for (int i = 0; i < 2; i++) { const float x = p.x + (18 + 11 * i) * U; d->AddTriangleFilled({x, p.y + 11 * U}, {x + 11 * U, p.y + 19 * U}, {x, p.y + 27 * U}, LAMP); } text(d, s_body, 18, {p.x + 50 * U, p.y + 7 * U}, FOAM, "Skipping"); }
}
bool ui_key(int sc) { if (ui_capture <= 0) { if (ui_capture < 0 && sc == SDL_SCANCODE_ESCAPE) { ui_capture = 0; return true; } return false; } set.key[ui_capture - 1] = sc; ui_capture = 0; apply_icons(); settings_save(); return true; }
bool ui_button(int code) { if (ui_capture >= 0) return false; set.pad[-ui_capture - 1] = code; ui_capture = 0; apply_icons(); settings_save(); return true; }
