/* setjmp/longjmp without stack unwinding. Clang's __builtin_setjmp restores a wrong frame pointer on Win64 (it saves
 * rsp-as-frame while the function addresses its locals from rbp = rsp + 128), so Windows gets its own. */
#pragma once
#include <stdint.h>
#if defined(_WIN32) && defined(__x86_64__)
typedef struct { uint64_t r[30]; } JumpBuf;
int rt_setjmp(JumpBuf *b) __attribute__((returns_twice));
void rt_longjmp(JumpBuf *b) __attribute__((noreturn));
#define RT_JUMP_ASM __asm__(".text\n.globl rt_setjmp\nrt_setjmp:\n" \
  "movq %rbx,0(%rcx)\nmovq %rbp,8(%rcx)\nmovq %rdi,16(%rcx)\nmovq %rsi,24(%rcx)\nmovq %r12,32(%rcx)\nmovq %r13,40(%rcx)\nmovq %r14,48(%rcx)\nmovq %r15,56(%rcx)\n" \
  "leaq 8(%rsp),%rax\nmovq %rax,64(%rcx)\nmovq (%rsp),%rax\nmovq %rax,72(%rcx)\n" \
  "movups %xmm6,80(%rcx)\nmovups %xmm7,96(%rcx)\nmovups %xmm8,112(%rcx)\nmovups %xmm9,128(%rcx)\nmovups %xmm10,144(%rcx)\n" \
  "movups %xmm11,160(%rcx)\nmovups %xmm12,176(%rcx)\nmovups %xmm13,192(%rcx)\nmovups %xmm14,208(%rcx)\nmovups %xmm15,224(%rcx)\nxorl %eax,%eax\nret\n" \
  ".globl rt_longjmp\nrt_longjmp:\n" \
  "movq 0(%rcx),%rbx\nmovq 8(%rcx),%rbp\nmovq 16(%rcx),%rdi\nmovq 24(%rcx),%rsi\nmovq 32(%rcx),%r12\nmovq 40(%rcx),%r13\nmovq 48(%rcx),%r14\nmovq 56(%rcx),%r15\n" \
  "movups 80(%rcx),%xmm6\nmovups 96(%rcx),%xmm7\nmovups 112(%rcx),%xmm8\nmovups 128(%rcx),%xmm9\nmovups 144(%rcx),%xmm10\n" \
  "movups 160(%rcx),%xmm11\nmovups 176(%rcx),%xmm12\nmovups 192(%rcx),%xmm13\nmovups 208(%rcx),%xmm14\nmovups 224(%rcx),%xmm15\n" \
  "movq 64(%rcx),%rsp\nmovl $1,%eax\njmpq *72(%rcx)\n")
#else
#include <setjmp.h>
typedef struct { jmp_buf j; } JumpBuf;
#define rt_setjmp(b) _setjmp((b)->j)
#define rt_longjmp(b) longjmp((b)->j, 1)
#define RT_JUMP_ASM struct rt_jump_unused
#endif
