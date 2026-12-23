/* The window and renderer (view.cpp, built on Aurora). Plain C interface, so the game can load it as a library. */
#pragma once
#include <stdint.h>
#ifdef _WIN32
#define VIEW_API __declspec(dllexport)
#else
#define VIEW_API __attribute__((visibility("default")))
#endif
#ifdef __cplusplus
extern "C" {
#endif
VIEW_API void view_settings(const char *file, const char *folder);        /* before view_open: nagi.ini, and the folder with textures/ and icons/ (NULL: none) */
VIEW_API const char *view_disc(const char *use);                          /* the disc image in the settings; a path given replaces it when there is none */
VIEW_API int view_language(void);
VIEW_API void view_splash(void);                                         /* boot.png from the folder, fading in and out; any key or button ends it */
VIEW_API int view_launcher(int (*check)(const char *path, char *message, int n));   /* start screen; 1 = play, 0 = quit */
/* every frame: whether the game is in a cutscene (1), a talk (2) or neither -> what it should do */
typedef struct { double paused_ms; int speed, press_a, plain_icons, rumble_ok; float wide; int hud_edge; } ViewState;   /* wide: the window's shape, 1 = 4:3, 1.33 = 16:9 */
VIEW_API void view_state(int scene, ViewState *out);
VIEW_API void view_rumble(int on);
VIEW_API int view_open(const char *title, uint32_t w, uint32_t h, int headless, void (*log)(int level, const char *text));   /* 1 = ready */
VIEW_API void view_commands(const void *data, uint32_t n);
VIEW_API void view_sync(void);
VIEW_API int view_frame(uint32_t w, uint32_t h);                          /* present and start the next frame; 0 = the user closed the window */
VIEW_API void view_picture(const uint8_t *rgba, uint32_t w, uint32_t h, float zoom);  /* the next view_frame shows this over everything: videos the game writes to display memory itself */
VIEW_API int view_idle(void);                                            /* no new picture for a while: keeps the window alive; 0 = closed */
VIEW_API void view_before_copy(void);
VIEW_API int view_shot(const char *path);                                 /* saves the next presented frame as .ppm or .bmp */
VIEW_API int view_pad2(uint32_t pad[7], int motor);                       /* controller 2, the same way: a second gamepad or the keyboard. 0 = nobody there */
VIEW_API void view_pad(uint32_t pad[7]);                                  /* controller 1 from keyboard + first gamepad: buttons, stick x y, C-stick x y, L, R */
VIEW_API void view_audio(const int16_t *lr, uint32_t frames, uint32_t rate);   /* sound to play next, left then right */
VIEW_API uint32_t view_audio_gaps(void);                                 /* times the speaker ran dry */
VIEW_API void view_tags(const int on[2], const float xy[4], const int who[2]);              /* where the players' heads are, for their names: before every view_frame */
VIEW_API void view_join(const char *code);                                /* the small launcher: joins friends' games until the window is closed; code: join this one at once, or NULL */
VIEW_API void view_close(void);
#ifdef __cplusplus
}
#endif
