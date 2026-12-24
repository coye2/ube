/* Playing over the internet (online.dll): this PC runs the game and streams picture and sound to one friend's browser, whose controls come
 * back as controller 2. WebRTC, straight between the two; a small server only introduces them (tools: ../../magma, ../../deploy/room.js).
 * Loaded by view.dll when it is there. All calls return at once; the work happens on threads of its own. */
#ifndef ONLINE_H
#define ONLINE_H
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
#ifdef ONLINE_BUILD
#define ONLINE_API __declspec(dllexport)
#else
#define ONLINE_API
#endif
enum { ONLINE_OFF, ONLINE_CONNECTING, ONLINE_WAITING, ONLINE_JOINING, ONLINE_PLAYING, ONLINE_FAILED };
typedef struct { int state; char code[8]; char message[160]; int ping_ms, kbps, fps, width, height; float encode_ms; int relayed; unsigned lost; int joining, paused; } OnlineState;   /* joining: this PC is the friend */
ONLINE_API int online_host(const char *server, int secure);               /* "name.workers.dev"; starts waiting for a friend */
ONLINE_API void online_stop(void);
ONLINE_API void online_state(OnlineState *o);
ONLINE_API int online_wants(void);                                        /* 1 = a friend is watching and the encoder is free: hand over the next picture */
ONLINE_API void online_frame(const uint8_t *rgba, uint32_t w, uint32_t h, float aspect, float zoom);   /* zoom > 1: the top and bottom may be cut off to fill a wide picture */
ONLINE_API void online_audio(const int16_t *lr, uint32_t frames, uint32_t rate);
ONLINE_API int online_pad(uint32_t pad[7]);                               /* the friend's controller; 0 = nobody there */
ONLINE_API void online_paused(int on);
/* the other side: joining a friend's game from here instead of a browser. State and stop are shared */
typedef struct { uint8_t font, effect, c1[3], c2[3]; } OnlineStyle;             /* how a name looks: native/ui/ui.cpp FONTS, EFFECTS */
typedef struct { char name[2][52]; int on[2]; float x[2], y[2]; OnlineStyle style[2]; } OnlineTags;       /* players 1 and 2: their names, and where their heads are in the picture (-1..1) */
ONLINE_API void online_name(const char *mine, const OnlineStyle *style);                            /* this side's name; may be called at any time */
ONLINE_API void online_tags(OnlineTags *t, int set);                      /* set: the host hands over the places, names are filled in; else: what the friend's side has received */
ONLINE_API int online_join(const char *server, int secure, const char *code);
ONLINE_API int online_picture(const uint8_t **rgba, uint32_t *w, uint32_t *h);   /* 1 = a new picture, valid until the next call */
ONLINE_API uint32_t online_sound(int16_t *lr, uint32_t max);              /* sound that has arrived since: frames at 48 kHz */
ONLINE_API void online_send_pad(const uint32_t pad[7]);
ONLINE_API int online_size(uint32_t *w, uint32_t *h);                     /* the size to hand pictures over in. Result 0: RGBA, not larger; 1, 2: NV12, exactly this size (BT.601, BT.709) through online_frame_yuv */
ONLINE_API void online_frame_yuv(const uint8_t *nv12, uint32_t w, uint32_t h, int kind);
ONLINE_API void online_seen(char *text, int n);                            /* what the friend's browser says about the picture it gets */
ONLINE_API void online_how(char *text, int n);                             /* what packs and unpacks the picture on this PC */
ONLINE_API int online_check(char *text, int n);                            /* tries both out, 1 = fine */
#ifdef __cplusplus
}
#endif
#endif
