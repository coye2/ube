#include "fiber.h"
#include <stdlib.h>
#include <stdio.h>
#define STACK (8u << 20)                              /* reserved; pages are committed as they are touched */
#ifdef _WIN32
#include <windows.h>
struct Fiber { void *h; void (*fn)(void *); void *arg; };
static VOID CALLBACK tramp(LPVOID p) { Fiber *f = p; f->fn(f->arg); abort(); }
Fiber *fiber_host(void) { Fiber *f = calloc(1, sizeof *f); f->h = ConvertThreadToFiber(NULL); return f; }
Fiber *fiber_new(void (*fn)(void *), void *arg) {
  Fiber *f = calloc(1, sizeof *f); f->fn = fn; f->arg = arg;
  if (!(f->h = CreateFiberEx(1 << 16, STACK, FIBER_FLAG_FLOAT_SWITCH, tramp, f))) { fprintf(stderr, "CreateFiberEx failed\n"); exit(1); }
  return f;
}
void fiber_switch(Fiber *from, Fiber *to) { (void)from; SwitchToFiber(to->h); }
#else
#include <ucontext.h>
#include <sys/mman.h>
#include <stdint.h>
struct Fiber { ucontext_t u; void (*fn)(void *); void *arg; };
static void tramp(unsigned hi, unsigned lo) { Fiber *f = (Fiber *)((uintptr_t)hi << 32 | lo); f->fn(f->arg); abort(); }
Fiber *fiber_host(void) { return calloc(1, sizeof(Fiber)); }
Fiber *fiber_new(void (*fn)(void *), void *arg) {
  Fiber *f = calloc(1, sizeof *f); f->fn = fn; f->arg = arg;
  void *s = mmap(NULL, STACK, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
  if (s == MAP_FAILED) { perror("mmap"); exit(1); }
  getcontext(&f->u); f->u.uc_stack.ss_sp = s; f->u.uc_stack.ss_size = STACK;
  makecontext(&f->u, (void (*)(void))tramp, 2, (unsigned)((uintptr_t)f >> 32), (unsigned)(uintptr_t)f);
  return f;
}
void fiber_switch(Fiber *from, Fiber *to) { swapcontext(&from->u, &to->u); }
#endif
