/* Translates the console's raw GX command stream into the stream Aurora (github.com/encounter/aurora, MIT) executes:
 * the same CP/XF/BP commands, with memory addresses replaced by host pointers. */
#pragma once
#include "runtime.h"
typedef struct {
  void (*commands)(const void *data, uint32_t n);                       /* a batch of whole commands */
  void (*sync)(void);                                                   /* returns once all commands so far have read what they need from guest memory */
  void (*before_copy)(void);
  void (*frame)(uint32_t w, uint32_t h);                                /* the picture was copied out: present it, w x h console pixels */
} GxaSink;
void gxa_init(GX *g, const GxaSink *sink);
void gxa_load_state(const uint32_t *cp, const uint32_t *bp, const uint32_t *xf);   /* start in the middle of a run (captured frames) */
void gxa_flush(void);
/* widescreen: how much wider than 4:3 the picture is (1 = not). Flat (orthographic) drawing on the whole screen is narrowed by it, so text and
 * menus keep their shape; what covers the full width (fades, bars, copies of the picture) stays full. gxa_edge: narrow towards the nearer
 * side instead of the middle (hearts, buttons, map). The 3D view is the game's own business: it gets its camera ratio from main.c. */
extern float gxa_wide; extern int gxa_edge;
extern int gxa_backdrop;                             /* 1 = this frame's 3D drawing is only a backdrop that does not reach the sides of the wider picture (menus) */
extern float gxa_zoom;                               /* how much the game's camera is zoomed at the moment, so that this can be told */
typedef struct { int on, who; float x, y; } GxaTag;       /* the place above a player's head, -1..1 from the left and from the top of the picture */
int gxa_people(const char *file);                     /* tools/ttl-people.mjs: which textures are which hero */
void gxa_tags(GxaTag t[2]);                          /* players 1 and 2 in the last frame */
int gxa_seen(const char *file);                       /* write every new texture the game draws with to this file (added to at its end), for tools/hd-pack.mjs */
extern int gxa_corners;                              /* 1 = in levels, flat drawing in the corners goes to the sides (for games without gxa_edge's hook) */
extern int gxa_3d;                                   /* 1 = 3D drawing on the whole screen gets the wider view here too (the game's own camera stays 4:3) */
extern int gxa_skip;                                                    /* 1 = leave out all drawing (fast forward); state and copies still go through */
