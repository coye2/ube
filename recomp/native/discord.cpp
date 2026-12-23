/* Discord Rich Presence: tells the Discord program on this PC what is being played, through its named pipe. Nothing goes anywhere else.
 * It needs an "application" at discord.com/developers, whose name is what Discord shows after "Playing". */
#include "discord.h"
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <ctime>
#include <mutex>
#include <string>
#include <thread>
static std::mutex m; static std::condition_variable cv; static std::string s_id, s_now, s_sent; static bool s_dirty, s_started;
static std::string esc(const std::string &s) { std::string o; for (char c : s) { if (c == '"' || c == '\\') o += '\\'; if ((unsigned char)c >= 32) o += c; } return o; }
static bool put(HANDLE h, uint32_t op, const std::string &s) { std::string b(8, 0); const uint32_t n = (uint32_t)s.size(); memcpy(&b[0], &op, 4); memcpy(&b[4], &n, 4); b += s; DWORD w = 0; return WriteFile(h, b.data(), (DWORD)b.size(), &w, nullptr) && w == b.size(); }
static bool drain(HANDLE h, bool wait) {                                   /* answers are read and not needed; false = the pipe is gone */
  for (int k = 0; k < (wait ? 100 : 1); k++) { DWORD n = 0; if (!PeekNamedPipe(h, nullptr, 0, nullptr, &n, nullptr)) return false; if (n) { char b[4096]; DWORD g = 0; if (!ReadFile(h, b, n < sizeof b ? n : sizeof b, &g, nullptr)) return false; if (wait) return g >= 4 && *(uint32_t *)b == 1; } if (wait) Sleep(30); } return !wait;
}
static void work() {
  HANDLE h = INVALID_HANDLE_VALUE; std::string id;
  for (;;) {
    std::string want, now_id; { std::unique_lock<std::mutex> l(m); cv.wait_for(l, std::chrono::seconds(5), [] { return s_dirty; }); s_dirty = false; want = s_now; now_id = s_id; }
    if (h != INVALID_HANDLE_VALUE && (now_id != id || !drain(h, false))) { CloseHandle(h); h = INVALID_HANDLE_VALUE; }
    if (now_id.empty()) continue;
    if (h == INVALID_HANDLE_VALUE) {
      for (int k = 0; k < 10 && h == INVALID_HANDLE_VALUE; k++) h = CreateFileA(("\\\\.\\pipe\\discord-ipc-" + std::to_string(k)).c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
      if (h == INVALID_HANDLE_VALUE) continue; id = now_id; s_sent.clear();
      if (!put(h, 0, "{\"v\":1,\"client_id\":\"" + esc(id) + "\"}") || !drain(h, true)) { CloseHandle(h); h = INVALID_HANDLE_VALUE; std::this_thread::sleep_for(std::chrono::seconds(15)); continue; }
    }
    if (want == s_sent) continue; static int n;
    if (put(h, 1, "{\"cmd\":\"SET_ACTIVITY\",\"nonce\":\"" + std::to_string(++n) + "\",\"args\":{\"pid\":" + std::to_string(GetCurrentProcessId()) + (want.empty() ? "" : ",\"activity\":" + want) + "}}")) s_sent = want;
    std::this_thread::sleep_for(std::chrono::seconds(4));                  /* Discord takes only a few changes a minute */
  }
}
void discord_show(const char *app, const DiscordInfo *i) {
  static const long long since = (long long)std::time(nullptr); std::string a;
  if (i) {
    a = "{\"timestamps\":{\"start\":" + std::to_string(since) + "},\"assets\":{\"large_image\":\"" + esc(i->image) + "\",\"large_text\":\"Magma, a PC port by CoyeLabs\"}";
    if (i->details[0]) a += ",\"details\":\"" + esc(i->details) + "\""; if (i->state[0]) a += ",\"state\":\"" + esc(i->state) + "\"";
    if (i->players) a += ",\"party\":{\"id\":\"magma-" + std::to_string(GetCurrentProcessId()) + "-" + std::to_string(since) + "\",\"size\":[" + std::to_string(i->players) + ",2]}";
    if (i->join[0]) a += ",\"buttons\":[{\"label\":\"Join as player 2\",\"url\":\"" + esc(i->join) + "\"}]"; a += "}";
  }
  const std::lock_guard<std::mutex> l(m); if (a == s_now && s_id == app) return; s_now = a; s_id = app; s_dirty = true; cv.notify_one(); if (!s_started) { s_started = true; std::thread(work).detach(); }
}
#else
void discord_show(const char *, const DiscordInfo *) {}
#endif
