/* Magma Join: a small launcher for the friend's PC. It holds no game and needs no disc: it shows the picture and plays the sound that a friend's
 * Magma sends, and sends this PC's controller back (view.dll, online.dll). "Magma Join.exe" [CODE] */
#include <windows.h>
#include <stdio.h>
#include <string.h>
#include "../view.h"
static FILE *lf; static void note(int level, const char *t) { if (lf && level >= 1) { fprintf(lf, "[%d] %s\n", level, t); fflush(lf); } }
int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR cmd, int show) {
  (void)h; (void)p; (void)show; char dir[MAX_PATH]; GetModuleFileNameA(NULL, dir, sizeof dir); char *e = strrchr(dir, '\\'); if (e) *e = 0; SetCurrentDirectoryA(dir); lf = fopen("magma-join.log", "w");
  HMODULE m = LoadLibraryA("view.dll"); if (!m) { MessageBoxA(NULL, "view.dll is missing or damaged. Unpack the whole folder again.", "Magma", MB_ICONERROR); return 1; }
#define F(n) __typeof__(&view_##n) n = (void *)GetProcAddress(m, "view_" #n); if (!n) return 1
  F(settings); F(open); F(splash); F(join); F(close);
  char ini[MAX_PATH + 32], code[8] = ""; snprintf(ini, sizeof ini, "%s\\magma-join.ini", dir); while (*cmd == ' ' || *cmd == '"') cmd++; for (int k = 0; k < 6 && cmd[k] && cmd[k] != '"' && cmd[k] != ' '; k++) { code[k] = cmd[k]; code[k + 1] = 0; }
  settings(ini, dir); if (!open("Magma", 1280, 720, 0, note)) { MessageBoxA(NULL, "The window could not be opened. Please update the graphics driver.", "Magma", MB_ICONERROR); return 1; }
  splash(); join(strlen(code) == 6 ? code : NULL); close(); if (lf) fclose(lf); TerminateProcess(GetCurrentProcess(), 0); return 0;
}
