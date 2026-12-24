/* Native runtime for recompiled GameCube code: guest threads on fibers, interrupts, hardware model, disc. */
#pragma once
#include "ppc_rt.h"
#include <stddef.h>
#include <stdio.h>

/* ---- tables emitted next to the generated code (tools/native-gen.mjs, tools/rel-c.mjs) ---- */
typedef struct { uint32_t addr; void (*fn)(CPU *); } DolFn;
extern const DolFn ppc_dol_fns[];
extern const int ppc_dol_fn_count;
extern const uint32_t ppc_hook_write;                                     /* address of __FileWrite when the symbols name it, else 0 */
extern const uint32_t ppc_flat_callers[][2], ppc_hud_draws[];             /* functions that place flat things over 3D ones; draw functions of the on-screen display */
void ww_project(CPU *c, void (*game)(CPU *));                            /* wraps mDoLib_project */
extern float ww_wide; extern int *ww_hud;                                /* widescreen factor; set to 1 while the display draws */
extern const uint32_t ppc_vm_base, ppc_vm_size, ppc_vm_words[];          /* code at virtual addresses (vmtext.bin), size 0 = none */
extern const int ppc_camera_hook;                                        /* 1 = the game's camera goes through toshi_projection */
void toshi_projection(CPU *c, void (*game)(CPU *)); extern float cam_wide, cam_zoom; void magma_create(CPU *c, void (*game)(CPU *)); void magma_alloc(CPU *c, void (*game)(CPU *));   /* wider view; menus: the 3D backdrop enlarged to cover it */
extern const char ppc_game_id[8];                                         /* the disc this code was made from */
extern const uint32_t ppc_game_info, ppc_button_white, ppc_hook_opening, ppc_game_hio, ppc_menu_flag;                    /* Wind Waker's g_dComIfG_gameInfo, fopMsgM_buttonW; 0 = unknown */
typedef struct { uint32_t off; void (*fn)(CPU *); } RelFn;
typedef struct { uint32_t id, text_section, text_size, count; const RelFn *fns; const char *name; } RelModule;
extern const RelModule ppc_rel_modules[];
extern const int ppc_rel_module_count;

/* ---- disc.c, rvz.c: .iso/.gcm, .ciso and .rvz ---- */
typedef struct Disc Disc;
Disc *disc_open(const char *path, char *err, size_t errn);
void disc_close(Disc *d);
void disc_read(Disc *d, uint64_t off, uint32_t len, uint8_t *dst);   /* past the end / missing blocks read as zeros */
extern int (*disc_extra)(uint64_t off, uint32_t len, uint8_t *dst);

/* ---- gx.c: graphics FIFO parser ---- */
typedef struct GX {
  uint32_t cp[256], bp[256], xf[0x1100];
  uint8_t *q; size_t n, cap, need;
  struct { uint64_t bytes, vertices; uint32_t draws, bp, cp, xf, lists, draw_done, tokens, xfb_copies, bad; } stats;
  struct { uint32_t trigger, dest, n; double last; } copies[12]; double now;                /* the kinds of picture copy seen: for reports on new games */
  void (*on_bp)(void *u, uint32_t reg, uint32_t v);
  void (*on_cmd)(void *u, const struct GX *g, const uint8_t *q, size_t len);   /* every whole command, display lists expanded, before it takes effect here */
  void (*on_frame)(void *u, const struct GX *g);                      /* EFB -> XFB copy */
  void *user;
} GX;
void gx_push(GX *g, int size, uint32_t v);
extern void (*gx_on_projection)(const uint32_t *p);
uint32_t gx_vertex_size(const GX *g, int fmt);

/* ---- hw.c: registers at 0xCC000000 ---- */
enum { INT_DI = 0x4, INT_SI = 0x8, INT_EXI = 0x10, INT_AI = 0x20, INT_DSP = 0x40, INT_VI = 0x100, INT_PE_TOKEN = 0x200, INT_PE_FINISH = 0x400 };
typedef struct HW {
  uint32_t regs[0x2000];                                                /* 0xCC000000-0xCC007FFF */
  double now;                                                           /* host clock in ms, set by the runtime */
  uint32_t rtc;                                                         /* seconds since 2000-01-01 at now == 0 */
  uint8_t sram[64], *aram;
  struct { int dev; uint32_t cursor, cmd; } exi[3];
  uint32_t vi_flips; double vi_flip_at; uint32_t vi_line, pe_isr, pe_token, dsp_mail; int dsp_full;
  struct { int running; uint32_t prev, cmd0, got, up[4]; int setup, ax; uint32_t ax_words; int64_t need; int frames; struct { uint32_t mail; int irq; } q[256]; unsigned head, tail; } dsp;
  struct { double base, start; int playing, fired; } ai;
  double next_vi; int vi_on, pal; uint32_t retraces;
  struct { uint32_t b, sx, sy, cx, cy, l, r; int motor, on; } pad[4];              /* controllers 1-4, plugged in or not: PAD button bits, sticks 0-255 (128 = centre), triggers */
  int snd;                                                              /* 1 = the real sound program (zelda_ucode.c) and AI DMA; 0 = only its acknowledgements */
  struct { int on; uint32_t at, blocks; double end; uint32_t buffers; } dma;   /* AI DMA: the buffer being played and when it ends */
  void (*on_audio)(const uint8_t *be, uint32_t frames, uint32_t rate);  /* every buffer as it starts: big-endian 16-bit pairs, right then left */
  uint64_t fifo_bytes; uint32_t di_reads; uint64_t di_bytes;
  void (*on_retrace)(void);                                             /* after every video retrace */
  void (*on_console)(char ch);
  void (*on_di)(uint32_t cmd, uint64_t off, uint32_t len, uint32_t mar);
  Disc *disc; GX gx;
} HW;
extern HW hw;
extern struct SoundInfo { int zelda; uint32_t boots, crc[8], len[8], lists, other[8], nother; } sound_info;   /* which sound programs the game started; zelda = Wind Waker's */
extern int hw_language;                                                 /* European discs: 0 English, 1 German, 2 French, 3 Spanish, 4 Italian */
void hw_init(Disc *disc);
uint32_t hw_read(uint32_t a, int size);
void hw_write(uint32_t a, int size, uint32_t v);
void hw_update(void);                                                   /* video retrace, audio frame; uses hw.now */
uint32_t hw_pending(void);
void hw_dsp_mail(uint32_t mail, int irq);
double hw_next(void);                                                   /* when the next device event is due */

/* ---- zelda_ucode.c: the sound program ---- */
typedef struct { uint64_t frames, voices, sources; uint32_t unknown, halted, early; } ZeldaStats;
extern ZeldaStats zelda_stats;
void zelda_reset(void);
void zelda_mail(uint32_t mail);
/* ---- ax_ucode.c: Nintendo's standard one ---- */
typedef struct { uint64_t lists, voices; uint32_t unknown, last_unknown, formats, sources; } AxStats;
extern AxStats ax_stats;
void ax_reset(void);
void ax_list(uint32_t addr, uint32_t words);

/* ---- card.c: memory card in slot A ---- */
typedef struct { int on; uint32_t reads, writes, erases, failed; } CardStats;
extern CardStats card_stats;
int card_open(const char *path, uint64_t time);                         /* creates a formatted card when there is no file */
int card_present(void);
void card_select(int on);
uint8_t card_byte(uint8_t in);
int card_irq(void);                                                     /* 1 = an erase or write just finished */

/* ---- runtime.c ---- */
typedef struct RT {
  int32_t tick_every;                 /* loop iterations between polls */
  double virtual_ms;                  /* > 0: time advances by this much per poll (deterministic runs), else host clock */
  double limit_ms;                    /* stop after this much guest time (0 = never) */
  void (*on_sc)(CPU *c);
  int (*on_poll)(void);               /* called on every poll; nonzero stops the run (window closed) */
  uint64_t ticks, interp_calls, idle; uint32_t exceptions, decrementers, switches, lossy, rfi_jumps, threads;
  double opening_at;                  /* guest time the opening legend last ran (dScnOpen_Execute) */
  char reason[160];
} RT;
extern RT rt;
extern CPU cpu;
void rt_init(void);                                                     /* allocates guest memory, indexes the function tables */
int rt_boot(Disc *d, uint32_t *entry, char *err, size_t errn);          /* low memory + main.dol, as the boot ROM leaves them */
int rt_load_dol(const uint8_t *dol, size_t n, uint32_t *entry);
void rt_run(uint32_t entry);                                            /* returns when the guest stops; see rt.reason */
void rt_stop(const char *fmt, ...);                                     /* from guest context: ends rt_run, does not return */
int rt_rel_loaded(const char *name);                                    /* is this module linked right now */
void rt_report(FILE *f);
void rt_projections(int on);                                            /* collect how the game sets its camera, for the report */
void rt_where(const void *p, char *out, size_t n);
double rt_clock(void);                                                 /* guest time, ms */
double rt_host(void);                                                  /* real time since the start, ms */
void rt_speed(double times);                                            /* fast forward */
void rt_forget(double host_ms);
