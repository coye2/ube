/* Runs recompiled guest code natively. One host thread; each guest (OS) thread is a fiber, so a guest context switch
 * is a fiber switch and there is one CPU state. Same model as src/runtime.js + src/threads.js:
 *  - interrupts are taken at polls (backward branches): the handler runs as a nested call ("exc" frame);
 *  - an rfi to a frame's address unwinds to it, any other rfi is a jump ("jump" frame, OS real-mode calls and entering
 *    handlers) or, with the MMU on and another OS context current, a thread switch;
 *  - a context load that continues inside our own stack sets c->resume and returns up to the matching resume site. */
#ifndef _WIN32
#define _DEFAULT_SOURCE
#endif
#include "runtime.h"
#include "heroes.h"
#include "fiber.h"
#include "jump.h"
RT_JUMP_ASM;
#include <stdlib.h>
#include <stdarg.h>
#include <time.h>
#ifdef _WIN32
#include <windows.h>
#endif

typedef void (*Fn)(CPU *);
enum { SRR0 = 26, SRR1 = 27, DEC = 22, DMAU = 922, DMAL = 923 };
#define LOCKED 0x01ffc000u                       /* 16 KiB locked cache: the end of the 32 MiB window. A game gets 24 MiB like the console, or up to here (rt_boot) */
#define OS_CTX 0x800000d4u                       /* OS globals: current context, active thread list, current thread */
#define OS_THREADS 0x800000dcu
#define OS_THREAD 0x800000e4u
#define OS_MODULES 0x800030c8u                   /* OSLink's list of loaded RELs */

uint8_t *ppc_mem;
CPU cpu;
RT rt = { .tick_every = 2000 };
void ppc_interp(CPU *c, uint32_t pc);

/* ---- clock ---- */
static double vnow, t_start;
static double host_ms(void) {
#ifdef _WIN32
  LARGE_INTEGER f, t; QueryPerformanceFrequency(&f); QueryPerformanceCounter(&t); return (double)t.QuadPart * 1000.0 / (double)f.QuadPart;
#else
  struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000.0 + t.tv_nsec / 1e6;
#endif
}
static double speed = 1, sp_host, sp_guest;                              /* guest clock = sp_guest + (host - sp_host) * speed */
double rt_clock(void) { return rt.virtual_ms > 0 ? vnow : sp_guest + (host_ms() - t_start - sp_host) * speed; }
double rt_host(void) { return host_ms() - t_start; }
void rt_speed(double s) { sp_guest = rt_clock(); sp_host = host_ms() - t_start; speed = s; }
void rt_forget(double host) { sp_host += host; }                           /* takes a stop of this many host ms out of the guest clock */
static double timebase(void) { return rt_clock() * 40500.0; }      /* 40.5 MHz: bus clock / 4 */
uint32_t ppc_mftb(CPU *c, uint32_t spr) {
  (void)c; if (rt.virtual_ms > 0) vnow += 0.0005;
  const uint64_t t = (uint64_t)timebase(); return spr == 269 ? (uint32_t)(t >> 32) : (uint32_t)t;
}

/* ---- function lookup: 4 KiB pages of function pointers, filled from the DOL table and, on demand, loaded RELs ---- */
static Fn *page[0x02000000 >> 12];
static uint32_t dol_lo = 0xffffffff, dol_hi;
static const RelModule *rel_by_id[4096];
static struct { uint32_t secs; } rel_cache[4096];
static int rel_dirty;

static Fn *vm_fns; static uint8_t *vm_ram;                          /* 0x7E000000-0x7FFFFFFF: that code, and what the game keeps beside it */
static int is_vm(uint32_t a) { return a - ppc_vm_base < ppc_vm_size; }
static void map_fn(uint32_t a, Fn f) {
  if (is_vm(a)) { if (!vm_fns && !(vm_fns = calloc(ppc_vm_size / 4 + 1, sizeof(Fn)))) abort(); vm_fns[(a - ppc_vm_base) >> 2] = f; return; }
  const uint32_t p = (a & RAM_MASK) >> 12; if (p >= sizeof page / sizeof *page) return;
  if (!page[p] && !(page[p] = calloc(1024, sizeof(Fn)))) abort();
  page[p][(a >> 2) & 1023] = f;
}
/* physical (MMU off) and uncached RAM addresses run the same code as 0x8xxxxxxx */
static uint32_t norm(uint32_t a) { return a < LOCKED || (a >= 0xc0000000 && a < 0xc0000000 + LOCKED) ? (a & RAM_MASK) | 0x80000000 : a; }
static int is_ram(uint32_t a) { return a >= 0x80000000 && a < 0x80000000 + LOCKED; }
static uint32_t ram32(uint32_t a) { return is_ram(a) ? LD32(a) : 0; }

static Fn rel_fn(const RelModule *m, uint32_t off) {
  uint32_t lo = 0, hi = m->count;
  while (lo < hi) { const uint32_t k = (lo + hi) / 2; if (m->fns[k].off < off) lo = k + 1; else hi = k; }
  return lo < m->count && m->fns[lo].off == off ? m->fns[lo].fn : NULL;
}
/* OSModuleInfo: id @0, next @4, section count @0xC, section table @0x10 (made absolute by OSLink) */
static uint32_t rel_sections(uint32_t id) {
  if (rel_dirty) { memset(rel_cache, 0, sizeof rel_cache); rel_dirty = 0; }
  if (id >= 4096) return 0;
  if (rel_cache[id].secs) return rel_cache[id].secs;
  int guard = 0;
  for (uint32_t m = ram32(OS_MODULES); is_ram(m) && guard++ < 1024; m = LD32(m + 4)) if (LD32(m) == id) return rel_cache[id].secs = LD32(m + 0x10);
  return 0;
}
uint32_t ppc_relbase(uint32_t module, uint32_t section) {
  const uint32_t s = rel_sections(module);
  return s ? LD32(s + 8 * section) & ~1u : 0;
}
static Fn lookup(uint32_t a) {
  if (is_vm(a)) return vm_fns ? vm_fns[(a - ppc_vm_base) >> 2] : NULL;
  if (is_ram(a)) {
    Fn *p = page[(a & RAM_MASK) >> 12], f;
    if (p && (f = p[(a >> 2) & 1023])) return f;
    if (a < dol_hi || !ppc_rel_module_count) return NULL;
    int guard = 0;                                                    /* code of a loaded REL */
    for (uint32_t m = ram32(OS_MODULES); is_ram(m) && guard++ < 1024; m = LD32(m + 4)) {
      const uint32_t id = LD32(m); const RelModule *r = id < 4096 ? rel_by_id[id] : NULL; if (!r) continue;
      const uint32_t base = LD32(LD32(m + 0x10) + 8 * r->text_section) & ~1u;
      if (a >= base && a - base < r->text_size) { if ((f = rel_fn(r, a - base))) map_fn(a, f); return f; }
    }
    return NULL;
  }
  if (a >= 0xa0000000 && a < 0xc0000000) {                            /* generated address of REL code */
    const uint32_t id = (a - 0xa0000000) >> 20; return rel_by_id[id] ? rel_fn(rel_by_id[id], a & 0xfffff) : NULL;
  }
  return NULL;
}
int ppc_has_fn(uint32_t a) { return lookup(norm(a)) != NULL; }
void ppc_icbi(CPU *c, uint32_t a) {                                   /* OSLink / OSUnlink flush the code they change */
  (void)c; a = norm(a); if (!is_ram(a) || a < dol_hi) return;
  const uint32_t p = (a & RAM_MASK) >> 12; if (page[p]) { free(page[p]); page[p] = NULL; }
  rel_dirty = 1;
}
int rt_rel_loaded(const char *name) {
  int id = -1, guard = 0; for (int k = 0; k < ppc_rel_module_count; k++) if (!strcmp(ppc_rel_modules[k].name, name)) id = (int)ppc_rel_modules[k].id;
  if (id >= 0) for (uint32_t m = ram32(OS_MODULES); is_ram(m) && guard++ < 1024; m = LD32(m + 4)) if ((int)LD32(m) == id) return 1;
  return 0;
}
float ww_wide = 1; int *ww_hud;
float cam_wide = 1, cam_zoom = 1;
void toshi_projection(CPU *c, void (*game)(CPU *)) {
  const uint32_t p = c->r[4]; if (cam_wide <= 1.001f || !is_ram(p)) { game(c); return; }
  const uint32_t x = LD32(p + 8), y = LD32(p + 12); float fx, fy; memcpy(&fx, &x, 4); memcpy(&fy, &y, 4); fx *= cam_zoom / cam_wide; fy *= cam_zoom;
  uint32_t v; memcpy(&v, &fx, 4); ST32(p + 8, v); memcpy(&v, &fy, 4); ST32(p + 12, v); game(c); ST32(p + 8, x); ST32(p + 12, y);
}
void ww_project(CPU *c, void (*game)(CPU *)) {
  const uint32_t out = c->r[4], lr = c->lr; game(c); if (ww_wide <= 1.001f || !is_ram(out)) return;
  for (const uint32_t (*r)[2] = ppc_flat_callers; (*r)[0]; r++) if (lr - (*r)[0] < (*r)[1]) {      /* the flat picture is narrowed later: place the point where it ends up right */
    uint32_t v = LD32(out); float x; memcpy(&x, &v, 4); x = 320 + (x - 320) * ww_wide; memcpy(&v, &x, 4); ST32(out, v); return;
  }
}
static uint32_t trail[16]; static unsigned ntrail;
static struct { uint32_t pc; uint64_t n; } missed[1024];               /* entries that were not found ahead of time: they run in the interpreter */
void ppc_call(CPU *c, uint32_t target) {
  uint32_t a = norm(target);
  trail[ntrail++ & 15] = a;
  if (a == ppc_hook_write && a && hw.on_console) {                     /* the C library's output routine: (file, text, &length) = OSReport / OSPanic text */
    const uint32_t s = c->r[4], n = LD32(c->r[5]); if (is_ram(s) && n < 4096) for (uint32_t k = 0; k < n; k++) hw.on_console((char)LD8(s + k));
  }
  if (a == ppc_hook_opening && a) rt.opening_at = hw.now;
  const Fn f = lookup(a);
  if (f && ww_hud) for (const uint32_t *h = ppc_hud_draws; *h != 0xffffffffu; h++) if (*h == a && a) { *ww_hud = 1; f(c); *ww_hud = 0; return; }
  if (f) { f(c); return; }
  /* REL code reached by its generated address in the middle of a function: interpret it where it is loaded */
  if (a >= 0xa0000000 && a < 0xc0000000) { const uint32_t id = (a - 0xa0000000) >> 20; const RelModule *r = rel_by_id[id]; const uint32_t b = r ? ppc_relbase(id, r->text_section) : 0; if (b) a = b + (a & 0xfffff); }
  if ((!is_ram(a) && !is_vm(a)) || (a & 3)) rt_stop("jump to non-code address %08x (lr %08x)", target, c->lr);
  rt.interp_calls++; { const unsigned k = a >> 2 & 1023; if (missed[k].pc != a) { if (missed[k].n) missed[k].n--; else missed[k].pc = a; } if (missed[k].pc == a) missed[k].n++; }
  ppc_interp(c, a);
}
void ppc_unimpl(CPU *c, uint32_t pc, uint32_t w) { rt_stop("unsupported instruction %08x at %08x (lr %08x)", w, pc, c->lr); }

/* ---- memory outside RAM ---- */
static uint64_t stray;
static void stray_note(const char *what, uint32_t a, int size, const void *from) {
  if (stray < 24) { char at[96]; rt_where(from, at, sizeof at); fprintf(stderr, "[rt] stray %s%d %08x lr %08x in %s\n", what, size * 8, a, cpu.lr, at); }
  if (++stray == 200000 && !sound_info.zelda) rt_stop("runaway: 200000 accesses outside memory, last %08x", a);
}
uint32_t ppc_slow_r(uint32_t a, int size) {
  if (a < 0x02000000) { const uint8_t *p = ppc_mem + a; return size == 4 ? (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3] : size == 2 ? (uint32_t)p[0] << 8 | p[1] : p[0]; }   /* physical */
  if (vm_ram && a >> 25 == 0x3f) { const uint8_t *p = vm_ram + (a & RAM_MASK); return size == 4 ? (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3] : size == 2 ? (uint32_t)p[0] << 8 | p[1] : p[0]; }
  if (a >> 26 == 0x33) { if ((a & 0xf800) == 0x6800) hw.now = rt_clock(); return hw_read(a, size); }
  if (a >> 24 == 0xe0) { const uint8_t *p = ppc_mem + LOCKED + (a & 0x3fff); return size == 4 ? (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3] : size == 2 ? (uint32_t)p[0] << 8 | p[1] : p[0]; }
  if (a >> 26 != 0x32) stray_note("read", a, size, __builtin_return_address(0));  /* 0xC8: EFB peeks */
  return 0;
}
void ppc_slow_w(uint32_t a, int size, uint32_t v) {
  if (a < 0x02000000) { for (int k = 0; k < size; k++) ppc_mem[a + k] = (uint8_t)(v >> (8 * (size - 1 - k))); return; }
  if (vm_ram && a >> 25 == 0x3f) { for (int k = 0; k < size; k++) vm_ram[(a & RAM_MASK) + k] = (uint8_t)(v >> (8 * (size - 1 - k))); return; }
  if (a >> 26 == 0x33) { if ((a & 0xf800) == 0x6800) hw.now = rt_clock(); hw_write(a, size, v); return; }
  if (a >> 24 == 0xe0) { uint8_t *p = ppc_mem + LOCKED + (a & 0x3fff); for (int k = 0; k < size; k++) p[k] = (uint8_t)(v >> (8 * (size - 1 - k))); return; }
  if (a >> 26 != 0x32) stray_note("write", a, size, __builtin_return_address(0));
}
void ppc_lcdma(CPU *c) {                                              /* locked cache <-> RAM, 32-byte lines */
  const uint32_t u = c->spr[DMAU], l = c->spr[DMAL]; if (!(l & 2)) return;
  uint32_t n = (u & 31) << 2 | ((l >> 2) & 3); if (!n) n = 128;
  for (uint32_t k = 0; k < n * 32; k += 32) {
    uint8_t *m = ppc_mem + (((u & ~31u) + k) & RAM_MASK), *q = ppc_mem + LOCKED + (((l & ~31u) + k) & 0x3fff);
    if (l & 0x10) memcpy(q, m, 32); else memcpy(m, q, 32);
  }
  c->spr[DMAL] &= ~2u;
}

/* ---- guest threads ---- */
enum { EXC, JUMP };
typedef struct Frame { uint32_t pc; int kind; struct Frame *prev; uint32_t live; JumpBuf jb; } Frame;
#define LIVE 0x6c697665u
typedef struct Thread { uint32_t ctx, start; int id; Frame *top; Fiber *fib; } Thread;
#define MAX_THREADS 256
static Thread threads[MAX_THREADS]; static int nthreads;
static Thread *cur; static Fiber *host;

static Thread *owner_of(uint32_t ctx) { for (int k = 0; k < nthreads; k++) if (ctx && threads[k].ctx == ctx) return &threads[k]; return NULL; }
void rt_stop(const char *fmt, ...) {
  va_list ap; va_start(ap, fmt); vsnprintf(rt.reason, sizeof rt.reason, fmt, ap); va_end(ap);
  fiber_switch(cur->fib, host); abort();
}
static void thread_main(void *p) {
  Thread *t = p; uint32_t pc = t->start;
  while (pc) {
    cpu.resume = 0; ppc_call(&cpu, pc);
    if (cpu.resume) { pc = cpu.resume; rt.lossy++; }                  /* the continuation is not on our stack: restart there */
    else pc = cpu.lr;
    cpu.resume = 0;
    if (pc) { ppc_tick(&cpu, pc); if (cpu.resume) pc = cpu.resume; }   /* keep polling even if the guest only ever returns to here */
  }
  rt_stop("guest entry function returned");
}
static Thread *thread_new(uint32_t ctx, uint32_t pc) {
  if (nthreads == MAX_THREADS) rt_stop("too many guest threads");
  Thread *t = &threads[nthreads]; *t = (Thread){ .ctx = ctx, .start = pc, .id = nthreads }; nthreads++; rt.threads = nthreads;
  t->fib = fiber_new(thread_main, t); return t;
}
/* The FPU registers belong to the running thread. The OS moves them lazily (FPU-unavailable exceptions, which are not
 * raised here), so they are kept with the fiber, and an interrupt handler gets its own copy to work on. */
typedef struct { double f[32][2]; uint32_t fpscr; } Fpu;
static void fpu_save(const CPU *c, Fpu *s) { memcpy(s->f, c->f, sizeof s->f); s->fpscr = c->fpscr; }
static void fpu_load(CPU *c, const Fpu *s) { memcpy(c->f, s->f, sizeof s->f); c->fpscr = s->fpscr; }
/* The OS loaded context ctx, which continues at target. Returns 1 when that has been taken care of. */
static int thread_switch(CPU *c, uint32_t target, uint32_t ctx) {
  if (ctx == cur->ctx) { if (ppc_has_fn(target)) return 0; c->resume = target; return 1; }
  Thread *me = cur, *to = owner_of(ctx);
  rt.switches++;
  if (to) c->resume = target; else { c->resume = 0; to = thread_new(ctx, target); }
  Fpu fpu; fpu_save(c, &fpu);
  cur = to; fiber_switch(me->fib, to->fib);
  fpu_load(c, &fpu); cur = me;                                      /* loaded again: c->resume holds our continuation */
  return 1;
}

static __attribute__((noinline, noreturn)) void unwind(Frame *f) { if (f->live != LIVE) rt_stop("internal error: unwinding to a dead frame"); rt_longjmp(&f->jb); }
static __attribute__((noinline)) void framed_call(CPU *c, uint32_t target, uint32_t back, int kind) {
  Frame f; f.pc = norm(back & ~3u); f.kind = kind; f.live = LIVE; f.prev = cur->top; cur->top = &f;
  if (!rt_setjmp(&f.jb)) ppc_call(c, target);
  f.live = 0; cur->top = f.prev;
}
static void exception(CPU *c, uint32_t vec, uint32_t pc) {
  rt.exceptions++; c->spr[SRR0] = pc; c->spr[SRR1] = c->msr & 0x87c0ffff; c->msr &= ~0xa030u;   /* EE, FP, IR, DR off */
  Fpu fpu; fpu_save(c, &fpu);
  framed_call(c, 0x80000000 | vec, pc, EXC);
  fpu_load(c, &fpu);
}
void ppc_rfi(CPU *c) {
  const uint32_t target = norm(c->spr[SRR0] & ~3u), ctx = LD32(OS_CTX);
  const int mmu = (c->spr[SRR1] & 0x30) == 0x30;
  c->msr = c->spr[SRR1];
  if (!cur->ctx) {                                                  /* boot thread: the OS's default thread heads the active list */
    const uint32_t t = ram32(OS_THREADS); if (is_ram(t)) cur->ctx = t;
  }
  /* another thread interrupted at the same address must not be mistaken for a return to our own frame */
  const Thread *o = mmu ? owner_of(ctx) : NULL;
  if (!o || o == cur) {
    int lossy = 0;
    for (Frame *f = cur->top; f; f = f->prev) { if (f->pc == target) { rt.lossy += lossy; unwind(f); } lossy |= f->kind == EXC; }
  }
  const int entering = cur->top && cur->top->kind == EXC;            /* the vector's rfi into the handler is a jump */
  if (mmu && !entering && cur->ctx && is_ram(ctx) && thread_switch(c, target, ctx)) return;
  rt.rfi_jumps++; framed_call(c, target, c->lr, JUMP);
}
void ppc_sc(CPU *c) { if (rt.on_sc) rt.on_sc(c); }

/* ---- polls: time, interrupts ---- */
static uint32_t dec_seen; static double dec_at = INFINITY;
static struct { uint32_t pc; uint64_t n; } hot[256];
void ppc_tick(CPU *c, uint32_t pc) {
  c->tick = rt.tick_every; rt.ticks++;
  hot[(pc >> 2) & 255].pc = pc; hot[(pc >> 2) & 255].n++;
  if (rt.virtual_ms > 0) vnow += rt.virtual_ms;
  if (rt.on_poll && rt.on_poll()) rt_stop("stopped by the user");
  hw.now = rt_clock();
  if (rt.limit_ms > 0 && (rt.virtual_ms > 0 ? hw.now : rt_host()) >= rt.limit_ms) rt_stop("time limit");
  hw_update();
  if (c->decw != dec_seen) { dec_seen = c->decw; const uint32_t d = c->spr[DEC]; dec_at = d >> 31 ? INFINITY : timebase() + d; }   /* every mtdec arms the timer, even with EE off */
  if (!(c->msr & 0x8000)) return;
  if (timebase() >= dec_at) { dec_at = INFINITY; c->spr[DEC] = 0xffffffff; rt.decrementers++; exception(c, 0x900, pc); return; }
  if (hw_pending()) { exception(c, 0x500, pc); return; }
  if (ram32(OS_THREADS) && !ram32(OS_THREAD)) {                      /* no thread is runnable: nothing happens before the next event */
    rt.idle++;
    double next = hw_next(); if (dec_at / 40500.0 < next) next = dec_at / 40500.0;
    const double wait = next - hw.now;
    if (wait > 0) {
      if (rt.virtual_ms > 0) vnow = next;
#ifdef _WIN32
      else if (wait > 2) Sleep(1);
#else
      else { struct timespec t = { 0, (long)((wait > 1 ? 1 : wait) * 1e6) }; nanosleep(&t, NULL); }
#endif
    }
    c->tick = 1;
  }
}

/* ---- setup ---- */
void rt_init(void) {
  if (!ppc_mem && !(ppc_mem = malloc(RAM_MASK + 1u + 64))) { fprintf(stderr, "out of memory\n"); exit(1); }
  memset(ppc_mem, 0, RAM_MASK + 1u + 64);
  if (ppc_vm_size) { free(vm_ram); if (!(vm_ram = calloc(1, 0x02000000))) { fprintf(stderr, "out of memory\n"); exit(1); } for (uint32_t k = 0; k < ppc_vm_size; k++) vm_ram[(ppc_vm_base + k) & RAM_MASK] = (uint8_t)(ppc_vm_words[k >> 2] >> (24 - 8 * (k & 3))); }
  memset(&cpu, 0, sizeof cpu);
  for (int k = 0; k < ppc_dol_fn_count; k++) {
    const uint32_t a = ppc_dol_fns[k].addr; map_fn(a, ppc_dol_fns[k].fn);
    if (a < dol_lo) dol_lo = a;
    if (!is_vm(a) && a + 4 > dol_hi) dol_hi = a + 4;
  }
  for (int k = 0; k < ppc_rel_module_count; k++) if (ppc_rel_modules[k].id < 512) rel_by_id[ppc_rel_modules[k].id] = &ppc_rel_modules[k];
}
static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3]; }
int rt_load_dol(const uint8_t *d, size_t n, uint32_t *entry) {
  if (n < 0x100) return 0;
  for (int k = 0; k < 18; k++) {
    const uint32_t off = be32(d + 4 * k), a = be32(d + 0x48 + 4 * k), size = be32(d + 0x90 + 4 * k); if (!size) continue;
    if (!is_ram(a) || size > 0x81800000 - a || off > n || size > n - off) return 0;
    memcpy(ppc_mem + PHYS(a), d + off, size);
    if (k < 7 && a + size > dol_hi) dol_hi = a + size;
  }
  *entry = be32(d + 0xe0); return is_ram(*entry);
}
int rt_boot(Disc *disc, uint32_t *entry, char *err, size_t errn) {
  uint8_t h[0x440], dh[0x100]; disc_read(disc, 0, sizeof h, h);
  memcpy(ppc_mem, h, 0x20);                                          /* game ID, maker, disc, version */
  const uint32_t dol = be32(h + 0x420); uint32_t size = 0x100;
  disc_read(disc, dol, sizeof dh, dh);
  for (int k = 0; k < 18; k++) { const uint32_t o = be32(dh + 4 * k), s = be32(dh + 0x90 + 4 * k); if (s && o < 0x1800000 && s < 0x1800000 && o + s > size) size = o + s; }
  uint8_t *b = malloc(size); if (!b) { snprintf(err, errn, "out of memory"); return 0; }
  disc_read(disc, dol, size, b);
  const int ok = rt_load_dol(b, size, entry); free(b);
  if (!ok) { snprintf(err, errn, "the disc's main.dol looks damaged"); return 0; }
  ST32(0x80000020, 0x0d15ea5e); ST32(0x80000024, 1); ST32(0x80000028, 0x01800000); ST32(0x8000002c, 3);
  ST32(0x800000f8, 162000000); ST32(0x800000fc, 486000000);             /* bus / CPU clock */
  hw.pal = h[3] == 'P';                                               /* game ID region: European discs boot in PAL */
  ST32(0x800000cc, hw.pal); ST32(0x800000d0, 0x01000000);               /* video mode, 16 MiB ARAM */
  const uint32_t fo = be32(h + 0x424), fs = be32(h + 0x428), fm = be32(h + 0x42c), room = fs > fm ? fs : fm; uint32_t top = 0x81800000, hi = top;
  if (fs && room < 0x400000) {
    uint8_t *t = malloc(fs), *more = NULL; uint32_t n = 0, r = room; if (t) { disc_read(disc, fo, fs, t); if (!strcmp(ppc_game_id, "GU6E78")) n = heroes_table(disc, t, fs, &more); if (n > r) r = n; if (n) top = (0x80000000u + LOCKED) & ~0xffffu; }   /* more heroes than the console had room for: 8 MiB more memory */
    hi = (top - r - 0x20) & ~31u; if (n) memcpy(ppc_mem + PHYS(hi), more, n); else disc_read(disc, fo, fs, ppc_mem + PHYS(hi)); ST32(0x80000038, hi); ST32(0x8000003c, r); free(t); free(more); if (n) { hi -= 0x100; heroes_room = hi; }
  }
  ST32(0x80000034, hi);
  if (hw.pal) {
    /* The boot ROM leaves VI running in PAL (equal to the SDK's __VIInit(VI_TVMODE_PAL_INT)), retrace interrupts included.
     * VIInit only programs VI itself when it is off, and then as NTSC, which a European game refuses to switch from. */
    static const uint16_t vi[][2] = { { 0, 5 }, { 3, 432 }, { 2, 106 | 75 << 8 }, { 5, 64 | 172 << 7 }, { 4, 380 << 1 }, { 7, 35 + 287 * 2 - 2 }, { 6, 1 + 2 }, { 9, 36 + 287 * 2 - 2 }, { 8, 0 + 2 },
      { 11, 13 | (619 << 5 & 0xffff) }, { 10, 11 | (617 << 5 & 0xffff) }, { 13, 12 | (618 << 5 & 0xffff) }, { 12, 10 | (620 << 5 & 0xffff) }, { 36, 0x2828 }, { 27, 1 }, { 26, 0x1001 }, { 25, 433 }, { 24, 313 | 0x1000 }, { 1, 0x0101 } };
    for (size_t k = 0; k < sizeof vi / sizeof *vi; k++) { uint32_t *w = &hw.regs[(0x2000 + 2 * vi[k][0]) >> 2]; const int s = vi[k][0] & 1 ? 0 : 16; *w = (*w & ~(0xffffu << s)) | (uint32_t)vi[k][1] << s; }
  }
  cpu.msr = 0x2032;                                                  /* FP available, MMU on, recoverable */
  return 1;
}
void rt_run(uint32_t entry) {
  t_start = host_ms(); if (!host) host = fiber_host();
  if (rt.virtual_ms <= 0) hw.rtc = (uint32_t)(time(NULL) - 946684800);
  cpu.tick = rt.tick_every;
  Thread *t = thread_new(ram32(OS_CTX), entry);
  cur = t; fiber_switch(host, t->fib);
}

/* ---- how a new game sets its camera (for the widescreen work) ----
 * The first few different places that load a 3D projection, with the calls that led there and where the game keeps the numbers. */
static struct { uint32_t key, n, lr[10], reg[8]; float p[7]; double at; } cams[6];
static float fbits(uint32_t v) { float f; memcpy(&f, &v, 4); return f; }
static void note_projection(const uint32_t *w) {
  if (w[6] != 0) return;
  uint32_t lr[10] = { cpu.lr }, key = cpu.lr; int n = 1; for (uint32_t sp = cpu.r[1]; n < 10 && is_ram(sp); n++) { const uint32_t nx = LD32(sp); if (!is_ram(nx) || nx <= sp) break; lr[n] = LD32(nx + 4); if (n < 6) key = key * 31 + lr[n]; sp = nx; }
  for (int k = 0; k < 6; k++) { if (cams[k].n && cams[k].key != key) continue; if (!cams[k].n) { cams[k].key = key; memcpy(cams[k].lr, lr, sizeof lr); } cams[k].n++; cams[k].at = hw.now; for (int j = 0; j < 6; j++) cams[k].p[j] = fbits(w[j]); memcpy(cams[k].reg, cpu.r + 24, 32); return; }
}
static void report_cameras(FILE *f) {
  uint32_t done[24]; int nd = 0;
  for (int k = 0; k < 6 && cams[k].n; k++) {
    fprintf(f, "camera %d: x%u, last at %.0f ms, matrix", k, cams[k].n, cams[k].at); for (int j = 0; j < 6; j++) fprintf(f, " %g", cams[k].p[j]);
    fprintf(f, "; calls"); for (int j = 0; j < 10 && cams[k].lr[j]; j++) fprintf(f, " %08x", cams[k].lr[j]); fprintf(f, "\n");
    /* its scale in screen units, looked for in memory as consecutive numbers x, y */
    int hits = 0; for (uint32_t a = 0; a + 32 < LOCKED && hits < 12; a += 4) { uint32_t v; memcpy(&v, ppc_mem + a, 4); v = __builtin_bswap32(v); if ((v >> 23 & 0xff) < 100 || (v >> 23 & 0xff) > 145) continue; const float x = fbits(v), want[3] = { cams[k].p[0], cams[k].p[0] * 320, 1 / cams[k].p[0] };
      for (int j = 0; j < 3; j++) if (fabsf(x - want[j]) < fabsf(want[j]) * 1e-5f) { fprintf(f, "  %08x:", 0x80000000u + a - 12); for (int i = -3; i < 7; i++) fprintf(f, " %g", (int)a + 4 * i < 0 ? 0 : fbits(LD32(0x80000000u + a + 4 * i))); fprintf(f, "\n"); hits++; break; } }
    for (int j = 0; j < 7 && cams[k].lr[j] && nd < 14; j++) {              /* the functions on the way, from their start */
      uint32_t s = 0, e = 0; for (int i = 0; i < ppc_dol_fn_count; i++) { const uint32_t a = ppc_dol_fns[i].addr; if (a < cams[k].lr[j]) { if (a > s) s = a; } else if (!e || a < e) e = a; }
      int seen = 0; for (int i = 0; i < nd; i++) seen |= done[i] == s; if (seen || !s) continue; done[nd++] = s;
      fprintf(f, "function %08x:", s); for (uint32_t a = s; a < e && a < s + 4 * 150; a += 4) fprintf(f, " %x", LD32(a)); fprintf(f, "\n");
    }
  }
}

/* ---- diagnostics ---- */
/* name a host code address: the recompiled function it is in ("guest 80306338+1c") or the nearest runtime function */
void rt_where(const void *p, char *out, size_t n) {
  const uintptr_t a = (uintptr_t)p; uintptr_t best = 0; uint32_t g = 0; const char *nm = NULL;
#define NEAR(f) ((uintptr_t)(f) <= a && (uintptr_t)(f) > best)
  for (int k = 0; k < ppc_dol_fn_count; k++) if (NEAR(ppc_dol_fns[k].fn)) { best = (uintptr_t)ppc_dol_fns[k].fn; g = ppc_dol_fns[k].addr; }
  for (int m = 0; m < ppc_rel_module_count; m++) for (uint32_t k = 0; k < ppc_rel_modules[m].count; k++) if (NEAR(ppc_rel_modules[m].fns[k].fn)) { best = (uintptr_t)ppc_rel_modules[m].fns[k].fn; g = ppc_rel_modules[m].fns[k].off; nm = ppc_rel_modules[m].name; }
  const struct { const char *n; uintptr_t a; } own[] = { { "ppc_interp", (uintptr_t)ppc_interp }, { "ppc_call", (uintptr_t)ppc_call }, { "ppc_rfi", (uintptr_t)ppc_rfi }, { "ppc_tick", (uintptr_t)ppc_tick }, { "framed_call", (uintptr_t)framed_call },
    { "thread_switch", (uintptr_t)thread_switch }, { "thread_main", (uintptr_t)thread_main }, { "ppc_relbase", (uintptr_t)ppc_relbase }, { "ppc_slow_r", (uintptr_t)ppc_slow_r }, { "ppc_slow_w", (uintptr_t)ppc_slow_w },
    { "hw_read", (uintptr_t)hw_read }, { "hw_write", (uintptr_t)hw_write }, { "hw_update", (uintptr_t)hw_update }, { "gx_push", (uintptr_t)gx_push }, { "disc_read", (uintptr_t)disc_read }, { "rt_where (or later library code)", (uintptr_t)rt_where } };
  const char *o = NULL; for (size_t k = 0; k < sizeof own / sizeof *own; k++) if (own[k].a <= a && own[k].a > best) { best = own[k].a; o = own[k].n; }
  if (o) snprintf(out, n, "%s+%llx", o, (unsigned long long)(a - best)); else if (best) snprintf(out, n, "guest %s%s%08x (host +%llx)", nm ? nm : "", nm ? ":" : "", g, (unsigned long long)(a - best)); else snprintf(out, n, "%p", p);
}
void rt_projections(int on) { gx_on_projection = on ? note_projection : NULL; }
void rt_report(FILE *f) {
  fprintf(f, "stopped: %s\n", rt.reason);
  fprintf(f, "guest time %.0f ms, %llu polls (%llu idle), %u interrupts (%u timer), %u thread switches, %u threads, %u lossy, %u rfi jumps, %llu interpreted calls, %llu stray accesses\n",
    rt_clock(), (unsigned long long)rt.ticks, (unsigned long long)rt.idle, rt.exceptions, rt.decrementers, rt.switches, rt.threads, rt.lossy, rt.rfi_jumps, (unsigned long long)rt.interp_calls, (unsigned long long)stray);
  fprintf(f, "disc: %u reads, %llu bytes; retraces %u; GX: %llu bytes, %u draws, %llu vertices, %u frames, %u unknown bytes\n", hw.di_reads, (unsigned long long)hw.di_bytes, hw.retraces,
    (unsigned long long)hw.gx.stats.bytes, hw.gx.stats.draws, (unsigned long long)hw.gx.stats.vertices, hw.gx.stats.xfb_copies, hw.gx.stats.bad);
  fprintf(f, "last indirect calls:"); for (unsigned k = ntrail > 16 ? ntrail - 16 : 0; k < ntrail; k++) fprintf(f, " %08x", trail[k & 15]);
  fprintf(f, "\nstack: %08x", cpu.lr);
  for (uint32_t sp = cpu.r[1], n = 0; n < 16 && is_ram(sp); n++) { const uint32_t nx = LD32(sp); if (!is_ram(nx) || nx <= sp) break; fprintf(f, " %08x", LD32(nx + 4)); sp = nx; }
  if (!sound_info.zelda) {                                          /* a new game: registers, and the code around the last calls */
    fprintf(f, "\nregisters:"); for (int k = 0; k < 32; k++) fprintf(f, " %08x", cpu.r[k]);
    fprintf(f, "\nctr %08x sdr1 %08x sr7 %08x hid2 %08x", cpu.ctr, cpu.spr[25], cpu.sr[7], cpu.spr[920]);
    uint32_t at[4] = { cpu.lr }; int n = 1; for (uint32_t sp = cpu.r[1]; n < 4 && is_ram(sp); n++) { const uint32_t nx = LD32(sp); if (!is_ram(nx) || nx <= sp) break; at[n] = LD32(nx + 4); sp = nx; }
    for (int k = 0; k < n; k++) { const uint32_t p = at[k] & ~3u; if (!is_ram(p - 128) && !is_vm(p - 128)) continue; fprintf(f, "\ncode %08x:", p - 128); for (uint32_t j = 0; j < 48; j++) fprintf(f, " %08x", LD32(p - 128 + 4 * j)); }
  }
  if (!sound_info.zelda) {
    fprintf(f, "\npicture copies (trigger, destination, times, last at ms):"); for (int k = 0; k < 12 && hw.gx.copies[k].n; k++) fprintf(f, " %06x %06x x%u %.0f,", hw.gx.copies[k].trigger, hw.gx.copies[k].dest, hw.gx.copies[k].n, hw.gx.copies[k].last);
    fprintf(f, "\nvideo registers:"); for (uint32_t r = 0x2000; r < 0x2070; r += 4) fprintf(f, " %08x", hw.regs[r >> 2]); fprintf(f, "\npicture address changed %u times, last at %.0f ms, draw done %u, tokens %u", hw.vi_flips, hw.vi_flip_at, hw.gx.stats.draw_done, hw.gx.stats.tokens);
  }
  fprintf(f, "\nhot loops:");
  for (int k = 0; k < 6; k++) { int b = 0; for (int j = 1; j < 256; j++) if (hot[j].n > hot[b].n) b = j; if (!hot[b].n) break; fprintf(f, " %08x x%llu", hot[b].pc, (unsigned long long)hot[b].n); hot[b].n = 0; }
  fprintf(f, "\n");
  if (rt.interp_calls) { fprintf(f, "entries missed:"); for (int k = 0; k < 40; k++) { int b = 0; for (int j = 1; j < 1024; j++) if (missed[j].n > missed[b].n) b = j; if (!missed[b].n) break; fprintf(f, " %08x x%llu", missed[b].pc, (unsigned long long)missed[b].n); missed[b].n = 0; } fprintf(f, "\n"); }
  if (!sound_info.zelda) { fprintf(f, "sound programs started: %u", sound_info.boots); for (uint32_t k = 0; k < sound_info.boots && k < 8; k++) fprintf(f, " %08x/%x", sound_info.crc[k], sound_info.len[k]); fprintf(f, "; %u command lists, %u other messages", sound_info.lists, sound_info.nother); for (uint32_t k = 0; k < sound_info.nother && k < 8; k++) fprintf(f, " %08x", sound_info.other[k]); fprintf(f, "\n"); }
  if (!sound_info.zelda) report_cameras(f);
  int guard = 0;                                                     /* OSThread: state @0x2C8, priority @0x2D0, queue @0x2DC, next @0x2FC */
  for (uint32_t t = ram32(OS_THREADS); is_ram(t) && guard++ < 64; t = LD32(t + 0x2fc)) {
    const uint32_t st = LD16(t + 0x2c8);
    fprintf(f, "thread %08x %s pri %d queue %08x pc %08x lr %08x\n", t, st == 1 ? "ready" : st == 2 ? "running" : st == 4 ? "waiting" : st == 8 ? "moribund" : "?", (int)LD32(t + 0x2d0), LD32(t + 0x2dc), LD32(t + 0x198), LD32(t + 0x84));
    if (!sound_info.zelda) { fprintf(f, "   called from"); for (uint32_t sp = LD32(t + 4), n = 0; n < 14 && is_ram(sp); n++) { const uint32_t nx = LD32(sp); if (!is_ram(nx) || nx <= sp) break; fprintf(f, " %08x", LD32(nx + 4)); sp = nx; } fprintf(f, "\n"); }
  }
}
