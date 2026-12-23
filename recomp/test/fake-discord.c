/* Stands in for Discord's pipe and prints what Magma tells it: fake-discord.exe SECONDS */
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
static HANDLE h; static int rd(void *p, DWORD n) { DWORD g = 0, a = 0; while (a < n) { if (!ReadFile(h, (char *)p + a, n - a, &g, 0) || !g) return 0; a += g; } return 1; }
static DWORD WINAPI end(void *p) { Sleep(atoi(p) * 1000); ExitProcess(0); }
int main(int c, char **v) {
  setvbuf(stdout, 0, _IONBF, 0); CreateThread(0, 0, end, c > 1 ? v[1] : "30", 0, 0); h = CreateNamedPipeA("\\\\.\\pipe\\discord-ipc-0", PIPE_ACCESS_DUPLEX, PIPE_TYPE_BYTE | PIPE_WAIT, 1, 65536, 65536, 0, 0); if (h == INVALID_HANDLE_VALUE) return 1;
  for (;;) { ConnectNamedPipe(h, 0); uint32_t q[2]; static char b[65536]; while (rd(q, 8) && q[1] < sizeof b && rd(b, q[1])) { b[q[1]] = 0; printf("op %u %s\n", q[0], b); const char *a = "{\"cmd\":\"DISPATCH\",\"evt\":\"READY\"}"; uint32_t r[2] = { 1, (uint32_t)strlen(a) }; DWORD w; WriteFile(h, r, 8, &w, 0); WriteFile(h, a, r[1], &w, 0); } DisconnectNamedPipe(h); }
}
