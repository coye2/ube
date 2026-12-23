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
VIEW_API int view_open(const char *title, uint32_t w, uint32_t h, int headless, void (*log)(int level, const char *text));   /* 1 = ready */
VIEW_API void view_commands(const void *data, uint32_t n);
VIEW_API void view_sync(void);
VIEW_API int view_frame(uint32_t w, uint32_t h);                          /* present and start the next frame; 0 = the user closed the window */
VIEW_API void view_before_copy(void);
VIEW_API int view_shot(const char *path);                                 /* saves the next presented frame as .ppm or .bmp */
VIEW_API void view_pad(uint32_t pad[7]);                                  /* controller 1 from keyboard + first gamepad: buttons, stick x y, C-stick x y, L, R */
VIEW_API int view_textures(const char *dir);                              /* HD texture pack: Dolphin file names (tex1_WxH_hash[_palettehash]_format.png/.dds), subfolders too; returns how many */
VIEW_API void view_audio(const int16_t *lr, uint32_t frames, uint32_t rate);   /* sound to play next, left then right */
VIEW_API uint32_t view_audio_gaps(void);                                 /* times the speaker ran dry */
VIEW_API void view_close(void);
#ifdef __cplusplus
}
#endif
