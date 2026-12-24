/* Nagi's own screens: start screen, pause menu, settings; and the settings themselves (kept in nagi.ini). Part of view.dll. */
#pragma once
#include <SDL3/SDL_gamepad.h>
#include <string>
#include "../online/online.h"
struct Net { decltype(&online_host) host; decltype(&online_stop) stop; decltype(&online_state) state; decltype(&online_wants) wants; decltype(&online_frame) frame; decltype(&online_audio) audio; decltype(&online_pad) pad; decltype(&online_paused) paused; decltype(&online_join) join; decltype(&online_picture) picture; decltype(&online_sound) sound; decltype(&online_send_pad) send_pad; decltype(&online_name) name; decltype(&online_tags) tags; decltype(&online_size) size; decltype(&online_how) how; decltype(&online_frame_yuv) frame_yuv; decltype(&online_seen) seen; };   /* online.dll's functions, or nothing */
extern Net net; bool net_start(), net_join(const char *code); std::string net_link(const char *code);
#include <string>
enum Act { A_A, A_B, A_X, A_Y, A_Z, A_L, A_R, A_START, A_DU, A_DD, A_DL, A_DR, A_SKIP, A_MENU, A_SU, A_SD, A_SL, A_SR, A_CU, A_CD, A_CL, A_CR, A_COUNT };
enum { TRIGGER = 100 };                                                    /* pad binding: SDL button, or TRIGGER + axis */
struct Settings {
  std::string disc, name, name2;                                           /* name: over this side's hero; name2: over player 2 on the same PC */
  int fullscreen = 0, scale = 0, msaa = 0, aniso = 16, vsync = 0, shape = 0, hud_edge = 1, fps = 0;       /* scale 0 = as sharp as the window */
  int volume = 80, quiet_background = 1;
  int style = 0;                                                           /* button pictures: 0 automatic, 1 Xbox, 2 PlayStation, 3 keyboard, 4 GameCube */
  int rumble = 1, deadzone = 15, invert_x = 0, invert_y = 0;
  int textures = 1;
  int font = 0, effect = 0, color1 = 0xffb040, color2 = 0xff5a1f, font2 = 0, effect2 = 0, color12 = 0x60d6ff, color22 = 0x4a6bff;   /* names: how both look */
  int discord = 1, discord_join = 0; std::string discord_id;               /* presence; a button for friends to join; the application's ID */
  int player2 = 0;                                                         /* 1 = the keyboard is player 2 (F2) while a gamepad is player 1 */
  int cutscenes = 1, skip_speed = 10;                                      /* 0 play, 1 hold a button to speed through, 2 always speed through */
  int language = 0;
  int key[A_COUNT], pad[A_COUNT];
  Settings();
};
extern Settings set;
void settings_file(const char *path);
void settings_save();
void ui_fonts();                                                           /* called once, when the UI library starts */
extern bool ui_open, ui_quit;                                              /* menu on screen; "Quit" chosen */
extern int ui_capture;                                                     /* waiting for a key or button to bind: action + 1, negative = pad */
void ui_draw(bool launcher, bool *play, int (*check)(const char *, char *, int));
bool ui_splash(unsigned long long picture, float aspect, double seconds, bool cut);   /* false once it is over */
void ui_names(const OnlineTags &t, float aspect); OnlineStyle name_style(bool mine); std::string discord_id();
void ui_client();                                                          /* the small launcher that only joins: no disc, no game settings */
void ui_picture(unsigned long long picture, float zoom, float aspect = 4.0f / 3);                   /* a 4:3 picture filling the height; zoom: how far its black bars may leave the window at the top and bottom */
void ui_overlay(bool skipping);                                            /* small signs over the game: skipping, frame rate */
void ui_note(const char *text);                                            /* a line over the game for a few seconds */
void ui_open_page(int page); void ui_brand(bool magma);
bool ui_key(int scancode); bool ui_button(int code);                       /* events for a binding being set; true = taken */
/* provided by view.cpp */
void apply_video(); void apply_icons(); int texture_files(bool made); void reload_textures(); const char *texture_folder();
SDL_Gamepad *the_pad(); int current_style();                               /* 1..4, "automatic" resolved */
std::string glyph(int act, int style);                                     /* icon file (without .png) for what is bound to an action */
std::string glyph_pad(int code, int style), glyph_key(int scancode);
unsigned long long icon_texture(const std::string &name);
