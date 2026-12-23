/* Test friend for online.dll: joins a code, prints what arrives. online-join.exe <server> <code> <seconds> */
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <math.h>
#include "../native/online/online.h"
int main(int argc, char **argv) {
  HMODULE m = LoadLibraryA("online.dll");
#define F(n) __typeof__(&online_##n) n = (void *)GetProcAddress(m, "online_" #n)
  F(join); F(stop); F(state); F(picture); F(sound); F(send_pad); join(argv[1], 0, argv[2]); static int16_t pcm[96000]; int was = -1, pics = 0; long snd = 0; double e = 0; setvbuf(stdout, 0, _IONBF, 0); const DWORD t0 = GetTickCount(); DWORD sec = t0;
  while (GetTickCount() - t0 < (DWORD)atoi(argv[3]) * 1000) {
    OnlineState o; state(&o); if (o.state != was) { printf("join: state %d %s\n", o.state, o.message); was = o.state; if (o.state == ONLINE_FAILED) break; }
    const uint8_t *px; uint32_t w, h; if (picture(&px, &w, &h)) { pics++; if (pics == 60) { FILE *f = fopen("join.ppm", "wb"); fprintf(f, "P6\n%u %u\n255\n", w, h); for (uint32_t i = 0; i < w * h; i++) fwrite(px + 4 * i, 1, 3, f); fclose(f); } }
    uint32_t n = sound(pcm, 48000); snd += n; { static FILE *a; if (!a) a = fopen("join.pcm", "wb"); fwrite(pcm, 4, n, a); fflush(a); } for (uint32_t i = 0; i < n; i++) e += pcm[2 * i] * (double)pcm[2 * i]; uint32_t p[7] = { 0x100, 200, 60, 128, 128, 0, 255 }; send_pad(p);
    if (GetTickCount() - sec > 2000) { printf("join: %d pictures/s, %ld sound frames/s, level %.0f | %dx%d ping %d ms %d kbit/s lost %u\n", pics / 2, snd / 2, snd ? sqrt(e / snd) : 0, o.width, o.height, o.ping_ms, o.kbps, o.lost); if (pics < 200) {} pics = pics >= 200 ? 201 : pics; snd = 0; e = 0; sec = GetTickCount(); static int base; const int k = pics; pics = 0; (void)base; (void)k; }
    Sleep(4);
  }
  stop(); return 0;
}
