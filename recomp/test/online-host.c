/* Test host for online.dll: a moving picture and a 440 Hz tone at 32 kHz (LOUD=1: loud and quiet in turn); prints the state and the friend's controller. online-host.exe <server> <seconds> */
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <math.h>
#include "../native/online/online.h"
int main(int argc, char **argv) {
  HMODULE m = LoadLibraryA("online.dll"); if (!m) { printf("no dll %lu\n", GetLastError()); return 1; }
#define F(n) __typeof__(&online_##n) n = (void *)GetProcAddress(m, "online_" #n)
  F(host); F(stop); F(state); F(wants); F(frame); F(audio); F(pad); F(name); F(tags); { const OnlineStyle y = { 3, 3, { 255, 176, 64 }, { 255, 90, 31 } }; name("Host", &y); } host(argv[1], 0); static uint8_t px[1920 * 1080 * 4]; static int16_t pcm[2 * 640]; double ph = 0; int was = -1; const int secs = atoi(argv[2]); setvbuf(stdout, 0, _IONBF, 0);
  LARGE_INTEGER q, t0, t; QueryPerformanceFrequency(&q); QueryPerformanceCounter(&t0); long audio_at = 0;
  for (int f = 0;; f++) {
    do { Sleep(1); QueryPerformanceCounter(&t); } while ((t.QuadPart - t0.QuadPart) * 60.0 / q.QuadPart < f); const double s = f / 60.0; if (s > secs) break;
    OnlineState o; state(&o); if (o.state != was) { printf("online: state %d code %s %s\n", o.state, o.code, o.message); was = o.state; }
    if (wants()) { for (int y = 0; y < 1080; y++) for (int x = 0; x < 1920; x++) { uint8_t *p = px + 4 * (y * 1920 + x); p[0] = (uint8_t)(x + f * 4); p[1] = (uint8_t)(y); p[2] = (uint8_t)((x ^ y) & 128); p[3] = 255; } frame(px, 1920, 1080, 16 / 9.0f, 1); }
    { OnlineTags t = { 0 }; t.on[0] = t.on[1] = 1; t.x[0] = -0.4f; t.y[0] = 0.1f; t.x[1] = (float)(0.5 + 0.3 * sin(s)); t.y[1] = -0.2f; tags(&t, 1); if (f % 240 == 0) printf("names: %s | %s\n", t.name[0], t.name[1]); }
    while (audio_at < s * 32000) { for (int i = 0; i < 640; i++) { pcm[2 * i] = pcm[2 * i + 1] = (int16_t)((getenv("LOUD") ? 2500 + 26000 * fmax(0, fmin(1, 12 * sin(audio_at / 32000.0 * 6.2832 * 1.5 + i / 32000.0 * 9.4248))) : 8000) * sin(ph)); ph += 440 * 6.283185307 / 32000; } audio(pcm, 640, 32000); audio_at += 640; }
    uint32_t p[7]; if (f % 120 == 0 && pad(p)) printf("pad b %04x stick %u,%u c %u,%u l %u r %u | ping %d ms, %d kbit/s, %d fps, %.1f ms, %dx%d\n", p[0], p[1], p[2], p[3], p[4], p[5], p[6], o.ping_ms, o.kbps, o.fps, o.encode_ms, o.width, o.height);
  }
  stop(); printf("stopped\n"); return 0;
}
