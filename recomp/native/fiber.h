/* Host fibers: one per guest thread. Windows Fibers / ucontext elsewhere. */
#pragma once
typedef struct Fiber Fiber;
Fiber *fiber_host(void);                              /* turn the calling host thread into a fiber (once) */
Fiber *fiber_new(void (*fn)(void *), void *arg);      /* fn must never return */
void fiber_switch(Fiber *from, Fiber *to);
