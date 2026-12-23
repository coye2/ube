// The AX mixer on made-up voices: PCM16, resampled PCM16, ADPCM, looping, the end of a one-shot voice, volume ramp and timed changes.
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { RT_H } from '../src/recomp-c.js';
const root = new URL('..', import.meta.url).pathname, dir = root + '.cfuzz/ax/'; mkdirSync(dir, { recursive: true });
writeFileSync(dir + 'ppc_rt.h', RT_H);
writeFileSync(dir + 'main.c', `#include "runtime.h"
#include <stdlib.h>
uint8_t *ppc_mem; CPU cpu; static int bad;
static void w16(uint32_t a, unsigned v) { ppc_mem[a] = v >> 8; ppc_mem[a + 1] = v; } static int g16(uint32_t a) { return (int16_t)(ppc_mem[a] << 8 | ppc_mem[a + 1]); }
static void wl(uint32_t a, uint32_t v) { w16(a, v >> 16); w16(a + 2, v & 0xffff); }
#define PB 0x2000u
#define W(i, v) w16(PB + 2 * (i), (v))
static void list(void) { uint32_t a = 0x1000; const uint16_t c[] = { 0, 0, 0x3000, 2, 0x8000, PB, 3, 0x0e, 0, 0x4000, 0, 0x5000, 0x0f }; for (int k = 0; k < 13; k++) w16(a + 2 * k, c[k]); ax_list(0x80001000, 13); }
static void pb(int fmt, uint32_t loop, uint32_t end, uint32_t cur, uint32_t ratio, int src, int looping) {
  memset(ppc_mem + PB, 0, 256); W(4, src); W(6, 3); W(7, 1); W(9, 0x8000); W(11, 0x4000); W(50, 0x7fff); W(55, looping); W(56, fmt); W(57, loop >> 16); W(58, loop); W(59, end >> 16); W(60, end); W(61, cur >> 16); W(62, cur); W(79, 0x800); W(83, ratio >> 16); W(84, ratio); }
#define OUT(i, right) g16(0x5000 + 4 * (i) + ((right) ? 0 : 2))
#define OK(c, ...) do { if (!(c)) { bad++; printf("ax WRONG: " __VA_ARGS__); putchar(10); } } while (0)
int main(void) {
  ppc_mem = calloc(1, RAM_MASK + 65); hw_init(NULL);
  for (int k = 0; k < 4096; k++) { const int v = (int)(12000 * sin(k * 0.05)); hw.aram[2 * k] = v >> 8; hw.aram[2 * k + 1] = v; }
  pb(0x0a, 0, 4000, 0, 0x10000, 2, 0); list();                                            /* PCM16, no resampling */
  int e = 0; for (int i = 0; i < 160; i++) { const int d = abs(OUT(i, 0) - (int)(12000 * sin(i * 0.05))); if (d > e) e = d; } OK(e <= 1, "pcm16 off by %d", e);
  e = 0; for (int i = 0; i < 160; i++) { const int d = abs(OUT(i, 1) - (int)(6000 * sin(i * 0.05))); if (d > e) e = d; } OK(e <= 1, "right volume off by %d", e);
  OK((uint16_t)g16(PB + 124) == 160, "position %d", g16(PB + 124));
  list(); OK(abs(OUT(0, 0) - (int)(12000 * sin(160 * 0.05))) <= 1, "second block does not go on");
  pb(0x0a, 0, 4000, 0, 0x8000, 1, 0); list();                                             /* half speed, linear: 3 samples of delay */
  e = 0; for (int i = 20; i < 160; i++) { const int d = abs(OUT(i, 0) - (int)(12000 * sin(((i + 1) * 0.5 - 4) * 0.05))); if (d > e) e = d; } OK(e <= 12, "half speed off by %d", e);
  pb(0x0a, 0, 99, 90, 0x10000, 2, 0); list(); OK(g16(PB + 14) == 0, "one-shot voice still running"); OK(OUT(9, 0) != 0 && OUT(40, 0) == 0, "after the end: %d %d", OUT(9, 0), OUT(40, 0));
  pb(0x0a, 50, 99, 90, 0x10000, 2, 1); list(); OK(g16(PB + 14) == 1, "looping voice stopped"); OK(abs(OUT(10, 0) - (int)(12000 * sin(50 * 0.05))) <= 1, "loop start %d", OUT(10, 0));
  pb(0x0a, 0, 4000, 0, 0x10000, 2, 0); W(10, 0xff9c); W(6, 0xb); list(); OK((uint16_t)g16(PB + 18) == (uint16_t)(0x8000 - 100 * 160), "ramp ends at %x", (uint16_t)g16(PB + 18));
  pb(0x0a, 0, 4000, 0, 0x10000, 2, 0); W(36, 1); W(39, 0x8000); W(40, 0x6000); w16(0x6000, 7); w16(0x6002, 0); list(); OK(OUT(60, 0) != 0 && OUT(70, 0) == 0, "timed stop: %d %d", OUT(60, 0), OUT(70, 0));
  { /* ADPCM: predictor 0 = straight, scale 2^10; samples +3 -2 repeated */ uint8_t *p = hw.aram + 0x4000; for (int f = 0; f < 40; f++) { p[8 * f] = 0x0a; for (int k = 1; k < 8; k++) p[8 * f + k] = 0x3e; }
    pb(0, 0x8002, 0x8000 + 16 * 40 - 1, 0x8002, 0x10000, 2, 0); W(80, 0x0a); list(); int w = 0; for (int i = 0; i < 160; i++) w += OUT(i, 0) != ((i & 1 ? -2048 : 3072) * 0x7fff >> 15); OK(!w, "adpcm: %d samples differ, first %d %d", w, OUT(0, 0), OUT(1, 0)); }
  return bad ? 1 : 0; }`);
execFileSync('gcc', ['-O1', '-g', '-w', '-fsanitize=address,undefined', '-fno-sanitize-recover=undefined', '-I' + dir, '-I' + root + 'native', '-o', dir + 't', dir + 'main.c', ...['hw.c', 'card.c', 'zelda_ucode.c', 'ax_ucode.c', 'gx.c', 'disc.c', 'rvz.c', 'third_party/zstddeclib.c'].map((f) => root + 'native/' + f), '-lm']);
execFileSync(dir + 't', { stdio: 'inherit', env: { ...process.env, ASAN_OPTIONS: 'detect_leaks=0' } });
console.log('ax test OK');
