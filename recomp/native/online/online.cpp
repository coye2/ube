#define ONLINE_BUILD
#include "online.h"
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <windows.h>
#include <winhttp.h>
#include <bcrypt.h>
#include <opus.h>
#include <rtc/rtc.hpp>
#include <vpx/vp8cx.h>
#include <vpx/vp8dx.h>
#include <vpx/vpx_decoder.h>
#include <vpx/vpx_encoder.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstring>
#include <functional>
#include <map>
#include <mutex>
#include <string>
#include <thread>
#include <vector>
#include "codec_win.h"
using std::string; using Lock = std::lock_guard<std::mutex>;
static double now_ms() { return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

static std::mutex s_m;                                                     /* guards everything below that is not atomic */
static OnlineState s_state; static std::atomic<int> s_run{0}; static std::thread s_sig, s_enc;
static void set_state(int st, const char *msg = "") { Lock l(s_m); s_state.state = st; std::snprintf(s_state.message, sizeof s_state.message, "%s", msg); }

/* ---- the friend's connection ---- */
struct VideoPacketizer final : rtc::RtpPacketizer {
  std::atomic<bool> h264{false}; uint16_t id = 1; using RtpPacketizer::RtpPacketizer; static constexpr size_t MAX = 1180;
  std::vector<rtc::binary> fragment(rtc::binary d) override {
    std::vector<rtc::binary> out;
    if (!h264) {                                                           /* VP8, RFC 7741: a descriptor with a 15-bit picture number before every piece */
      id = (id + 1) & 0x7fff;
      for (size_t p = 0; p < d.size(); p += MAX) { const size_t n = std::min(MAX, d.size() - p); rtc::binary b(4 + n); b[0] = std::byte(p ? 0x80 : 0x90); b[1] = std::byte(0x80); b[2] = std::byte(0x80 | id >> 8); b[3] = std::byte(id & 255); std::memcpy(b.data() + 4, d.data() + p, n); out.push_back(std::move(b)); }
      return out;
    }
    const uint8_t *p = (const uint8_t *)d.data(); const size_t n = d.size(); size_t at = n;                      /* H.264, RFC 6184: each part of the picture (NAL unit) whole, or in pieces (FU-A) */
    const auto next = [&](size_t k) { for (; k + 3 <= n; k++) if (!p[k] && !p[k + 1] && p[k + 2] == 1) return k; return n; };
    for (at = next(0); at < n;) {
      const size_t from = at + 3, to = next(from); size_t end = to; while (end > from && !p[end - 1]) end--; at = to; const size_t l = end - from; if (!l) continue; const uint8_t h = p[from];
      if (l <= MAX) { out.emplace_back(d.begin() + (ptrdiff_t)from, d.begin() + (ptrdiff_t)end); continue; }
      for (size_t q = from + 1; q < end; q += MAX) { const size_t k = std::min(MAX, end - q); rtc::binary b(2 + k); b[0] = std::byte((h & 0xe0) | 28); b[1] = std::byte((h & 31) | (q == from + 1 ? 0x80 : 0) | (q + k == end ? 0x40 : 0)); std::memcpy(b.data() + 2, p + q, k); out.push_back(std::move(b)); }
    }
    return out;
  }
};
struct BadLine final : rtc::MediaHandler {                                 /* tests: ONLINE_DROP = percent of packets that get lost */
  int share; explicit BadLine(int s) : share(s) {}
  void outgoing(rtc::message_vector &m, const rtc::message_callback &) override { std::erase_if(m, [&](auto &x) { return x->type != rtc::Message::Control && std::rand() % 100 < share; }); }
};
struct NackCount final : rtc::MediaHandler {                                /* how many packets the friend asks for again: the share that gets lost */
  std::function<void(uint32_t)> f; explicit NackCount(std::function<void(uint32_t)> g) : f(std::move(g)) {}
  void incoming(rtc::message_vector &m, const rtc::message_callback &) override {
    for (auto &x : m) { const uint8_t *p = (const uint8_t *)x->data(); size_t n = x->size(); if (n < 8 || p[1] < 200 || p[1] > 207) continue;
      while (n >= 8) { const size_t l = 4 * ((size_t)(p[2] << 8 | p[3]) + 1); if (l > n) break; if (p[1] == 205 && (p[0] & 31) == 1) { uint32_t c = 0; for (size_t k = 12; k + 4 <= l; k += 4) { c++; for (uint32_t b = (uint32_t)(p[k + 2] << 8 | p[k + 3]); b; b &= b - 1) c++; } f(c); } p += l; n -= l; } }
  }
};
struct Guest {
  string id; std::shared_ptr<rtc::PeerConnection> pc; std::shared_ptr<rtc::Track> video, audio; std::shared_ptr<rtc::DataChannel> dc; std::shared_ptr<rtc::RtpPacketizationConfig> vc, ac; std::shared_ptr<VideoPacketizer> pk; int vp8 = -1, h264 = -1, profile = 0, red = -1, opus = 111; std::atomic<uint32_t> cap{0}, nacks{0}; std::atomic<int> slow{0}; int level = 0; char seen[120] = "";      /* cap: the most its line should carry, kbit/s */
  std::atomic<bool> up{false}, answered{false}; std::atomic<double> heard{0}; std::atomic<uint32_t> remb{0};
};
static std::shared_ptr<Guest> s_guest; static std::vector<std::shared_ptr<Guest>> s_old;                   /* old ones are taken down by the matching thread, not from their own callbacks */
static std::atomic<int> s_hw{0};                                           /* the graphics card can pack H.264: 1 yes, -1 no, 0 not known yet */
static std::atomic<uint32_t> s_cap_w{1280}, s_cap_h{720}, s_send_kbps{0}; static std::atomic<int> s_format{0};        /* what the pictures should come as: 0 RGBA, 1 or 2 NV12 of exactly that size (BT.601, BT.709) */
static std::atomic<bool> s_key{true}, s_busy{false}, s_paused{false}; static std::atomic<uint32_t> s_kbits{0};
static uint32_t s_pad[7]; static uint16_t s_pad_seq; static double s_pad_at;
static std::shared_ptr<Guest> guest() { Lock l(s_m); return s_guest; }
static std::vector<string> s_out; static HANDLE s_wake;                    /* messages for the server */
static void to_server(string s) { { Lock l(s_m); s_out.push_back(std::move(s)); } SetEvent(s_wake); }

static string s_name, s_their_name; static OnlineStyle s_style, s_their_style; static OnlineTags s_tags; static_assert(sizeof(OnlineStyle) == 8);
static string clean(const char *p, size_t n) { string o; for (size_t k = 0; k < n && k < 48; k++) if ((unsigned char)p[k] >= 32 && p[k] != 127) o += p[k]; while (!o.empty() && ((unsigned char)o.back() & 0xc0) == 0x80 && o.size() > 46) o.pop_back(); return o; }
static void on_input(Guest &g, const rtc::binary &b) {
  if (b.empty()) return; const auto u = [&](size_t i) { return (uint32_t)std::to_integer<uint8_t>(b[i]); }; g.heard = now_ms();
  if (u(0) == 1 && b.size() >= 11) {                                       /* 1, number (2), buttons (2), stick x y, C-stick x y, L, R */
    const uint16_t seq = (uint16_t)(u(1) << 8 | u(2)); Lock l(s_m); if ((int16_t)(seq - s_pad_seq) <= 0 && now_ms() - s_pad_at < 1000) return;
    s_pad_seq = seq; s_pad_at = g.heard; s_pad[0] = (u(3) << 8 | u(4)) & 0x1f7f; for (int k = 0; k < 6; k++) s_pad[1 + k] = u(5 + k);
  } else if (u(0) == 3) { const string n = clean((const char *)b.data() + 1, b.size() - 1); Lock l(s_m); s_their_name = n; s_their_style = {0, 0, {0x60, 0xd6, 0xff}, {0x4a, 0x6b, 0xff}};   /* 3, the name alone, from older versions */
  } else if (u(0) == 5 && b.size() >= 9) { const string n = clean((const char *)b.data() + 9, b.size() - 9); Lock l(s_m); s_their_name = n; std::memcpy(&s_their_style, b.data() + 1, 8); }      /* 5, how it looks (8), the friend's name */
  else if (u(0) == 8 && b.size() >= 12) {                                  /* 8, how the picture arrives: per second shown, dropped (1 each), ms to unpack x 10, ms waiting, packets lost, width (2 each), 1 = by hardware */
    const uint32_t dec = u(3) << 8 | u(4); g.slow = dec > 150 && u(1) > 20 ? g.slow + 1 : u(2) > 6 && dec > 100 ? g.slow + 1 : 0; Lock l(s_m); std::snprintf(g.seen, sizeof g.seen, "%u a second, %u dropped, %.1f ms to unpack%s, %u ms waiting, %u lost, %u wide", u(1), u(2), dec / 10.0, u(11) ? " (hardware)" : "", u(5) << 8 | u(6), u(7) << 8 | u(8), u(9) << 8 | u(10)); }
  else if (u(0) == 7 && b.size() >= 3) g.cap = (u(1) << 8 | u(2)) * 100;                                                                  /* 7, the most it wants, in 100 kbit/s */
  else if (u(0) == 2 && b.size() >= 7) {                                 /* 2, time (4): sent back at once; then the ping it worked out last (2) */
    if (g.dc && g.dc->isOpen()) { rtc::binary r(b.begin(), b.begin() + 5); r.push_back(std::byte(s_paused ? 1 : 0)); try { g.dc->send(std::move(r)); } catch (...) {} }
    Lock l(s_m); s_state.ping_ms = (int)(u(5) << 8 | u(6));
  }
}
static int ext_id(const rtc::Description::Media &m, const char *uri) { for (int id : const_cast<rtc::Description::Media &>(m).extIds()) if (auto *e = const_cast<rtc::Description::Media &>(m).extMap(id); e && e->uri == uri) return id; return 0; }
static void set_track(const std::shared_ptr<Guest> &g, std::shared_ptr<rtc::Track> t) {
  auto d = t->description(); const bool v = d.type() == "video"; int pt = -1, best = 0; const auto has = [](const rtc::Description::Media::RtpMap *m, const char *x) { for (const auto &f : m->fmtps) if (f.find(x) != string::npos) return true; return false; };
  for (int k = 0; v && k < 40 && !s_hw; k++) Sleep(50);                    /* the graphics card is still being asked */
  for (int p : d.payloadTypes()) { if (!d.hasPayloadType(p)) continue; auto *m = d.rtpMap(p); if (!m) continue; const char *f = m->format.c_str();
    if (v && !_stricmp(f, "VP8") && g->vp8 < 0) g->vp8 = p; else if (!v && !_stricmp(f, "opus") && pt < 0) pt = g->opus = p; else if (!v && !_stricmp(f, "red") && m->clockRate == 48000 && g->red < 0) g->red = p;
    else if (v && s_hw > 0 && !_stricmp(f, "H264") && has(m, "packetization-mode=1")) { int pr = 0; for (const auto &x : m->fmtps) if (const size_t q = x.find("profile-level-id="); q != string::npos) pr = (int)std::strtol(x.substr(q + 17, 2).c_str(), nullptr, 16); if ((pr == 100 || pr == 77 || pr == 66) && pr > best) { best = pr; g->h264 = p; g->profile = pr; } } }
  if (v) pt = g->h264 >= 0 ? g->h264 : g->vp8;
  if (g->red >= 0 && pt >= 0 && !v) { bool ok = false; for (const auto &x : d.rtpMap(g->red)->fmtps) ok |= std::atoi(x.c_str()) == g->opus; if (!ok) g->red = -1; }
  for (int p : d.payloadTypes()) if (d.hasPayloadType(p) && p != pt && !(v ? p == g->vp8 : p == g->red)) d.removeRtpMap(p);
  if (pt < 0) { d.markRemoved(); t->setDescription(d); return; }
  if (v) for (int p : d.payloadTypes()) if (d.hasPayloadType(p)) d.rtpMap(p)->removeFeedback("transport-cc");                     /* the older kind of report is enough and simple: the receiver says what fits */
  if (const int id = ext_id(d, "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01")) d.removeExtMap(id);
  const uint32_t ssrc = v ? 0x4d41474d : 0x4d41474e; d.addSSRC(ssrc, "magma", v ? "picture" : "sound", v ? "picture" : "sound"); t->setDescription(d);
  auto c = std::make_shared<rtc::RtpPacketizationConfig>(ssrc, "magma", (uint8_t)(!v && g->red >= 0 ? g->red : pt), v ? 90000 : 48000); std::shared_ptr<rtc::MediaHandler> pk;
  if (v) { if (const int id = ext_id(d, "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay")) { c->playoutDelayId = (uint8_t)id; c->playoutDelayMin = 0; c->playoutDelayMax = 2;                 /* up to 20 ms to even out what arrives unevenly; more on a bad line only */ } auto q = std::make_shared<VideoPacketizer>(c); q->h264 = g->h264 >= 0; g->pk = q; pk = q; }
  else pk = std::make_shared<rtc::OpusRtpPacketizer>(c);
  pk->addToChain(std::make_shared<rtc::RtcpSrReporter>(c)); pk->addToChain(std::make_shared<rtc::RtcpNackResponder>(v ? 2048 : 128)); std::weak_ptr<Guest> w = g;
  if (v) { pk->addToChain(std::make_shared<rtc::PliHandler>([] { s_key = true; })); pk->addToChain(std::make_shared<NackCount>([w](uint32_t n) { if (auto g = w.lock()) g->nacks += n; })); pk->addToChain(std::make_shared<rtc::RembHandler>([w](unsigned r) { if (auto g = w.lock()) g->remb = r; })); }
  if (const char *x = std::getenv("ONLINE_DROP"); x) pk->addToChain(std::make_shared<BadLine>(std::atoi(x)));
  t->setMediaHandler(pk); if (v) { g->video = t; g->vc = c; } else { g->audio = t; g->ac = c; }
}
static void drop_guest(const char *msg) { Lock l(s_m); if (s_guest) { s_guest->up = false; s_old.push_back(s_guest); s_guest.reset(); } if (s_run && s_state.state != ONLINE_FAILED) { s_state.state = ONLINE_WAITING; std::snprintf(s_state.message, sizeof s_state.message, "%s", msg); } }
static void take_offer(const string &id, const string &sdp) {
  if (auto o = guest()) { if (o->up && now_ms() - o->heard < 4000) { to_server("answer " + id + "\nfull"); return; } drop_guest(""); }
  auto g = std::make_shared<Guest>(); g->id = id; g->heard = now_ms(); rtc::Configuration c; c.iceServers.emplace_back("stun:stun.cloudflare.com:3478"); c.iceServers.emplace_back("stun:stun.l.google.com:19302"); c.disableAutoNegotiation = true; c.maxMessageSize = 65536;
  g->pc = std::make_shared<rtc::PeerConnection>(c); std::weak_ptr<Guest> w = g;
  const auto answer = [w] { auto g = w.lock(); if (!g || g->answered.exchange(true)) return; if (auto d = g->pc->localDescription()) to_server("answer " + g->id + "\n" + string(*d)); };
  g->pc->onTrack([w](std::shared_ptr<rtc::Track> t) { if (auto g = w.lock()) try { set_track(g, t); } catch (const std::exception &e) { std::fprintf(stderr, "online: track: %s\n", e.what()); } });
  g->pc->onDataChannel([w](std::shared_ptr<rtc::DataChannel> dc) { auto g = w.lock(); if (!g) return; g->dc = dc; dc->onMessage([w](rtc::binary b) { if (auto g = w.lock()) on_input(*g, b); }, [](string) {}); });
  g->pc->onGatheringStateChange([answer](rtc::PeerConnection::GatheringState s) { if (s == rtc::PeerConnection::GatheringState::Complete) answer(); });
  g->pc->onStateChange([w](rtc::PeerConnection::State s) {
    auto g = w.lock(); if (!g || guest() != g) return;
    if (s == rtc::PeerConnection::State::Connected) { s_key = true; g->heard = now_ms(); g->up = true; rtc::Candidate a, b; const bool r = g->pc->getSelectedCandidatePair(&a, &b) && b.type() == rtc::Candidate::Type::Relayed; Lock l(s_m); s_state.relayed = r; s_state.state = ONLINE_PLAYING; s_state.message[0] = 0; }
    else if (s == rtc::PeerConnection::State::Failed) drop_guest("Your friend's connection did not work. They can try again."); else if (s == rtc::PeerConnection::State::Closed) drop_guest("Your friend left.");
  });
  { Lock l(s_m); s_guest = g; s_their_name.clear(); s_state.state = ONLINE_JOINING; s_state.message[0] = 0; s_pad_at = 0; }
  try { g->pc->setRemoteDescription(rtc::Description(sdp, "offer")); g->pc->setLocalDescription(rtc::Description::Type::Answer); }
  catch (const std::exception &e) { drop_guest(e.what()); to_server("answer " + id + "\nerror"); return; }
  std::thread([answer] { Sleep(1500); answer(); }).detach();               /* a STUN server that stays silent must not hold things up */
}

/* ---- the server that introduces the two: a WebSocket with plain text messages ---- */
static string random_text(int n) { static const char set[] = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; uint8_t b[64]; string s; while ((int)s.size() < n) { BCryptGenRandom(nullptr, b, sizeof b, BCRYPT_USE_SYSTEM_PREFERRED_RNG); for (uint8_t x : b) if (x < 248 && (int)s.size() < n) s += set[x % 31]; } return s; }
static void handle(const string &m) {
  const size_t nl = m.find('\n'); const string head = m.substr(0, nl), rest = nl == string::npos ? "" : m.substr(nl + 1);
  if (head == "ready") { Lock l(s_m); if (s_state.state == ONLINE_CONNECTING) { s_state.state = ONLINE_WAITING; s_state.message[0] = 0; } }
  else if (head.rfind("offer ", 0) == 0) take_offer(head.substr(6), rest);
  else if (head.rfind("bye ", 0) == 0) { auto g = guest(); if (g && g->id == head.substr(4) && !g->up) drop_guest(""); }
}
static HANDLE s_stop; static std::atomic<bool> s_joining{false}; static void joined_message(const string &m); static string s_mf_why;
static void signalling(string server, bool secure, string join) {
  string code = join.empty() ? random_text(6) : join; const string key = random_text(24); const size_t colon = server.find(':'); const string host = server.substr(0, colon); const int port = colon == string::npos ? (secure ? 443 : 80) : std::atoi(server.c_str() + colon + 1); int fails = 0;
  HINTERNET ses = WinHttpOpen(L"Magma", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, nullptr, nullptr, 0); if (!ses) ses = WinHttpOpen(L"Magma", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, nullptr, nullptr, 0);
  while (s_run) {
    { Lock l(s_m); std::snprintf(s_state.code, sizeof s_state.code, "%s", code.c_str()); }
    const std::wstring wh(host.begin(), host.end()); const string path = "/magma/room/" + code + (join.empty() ? "?host=" + key : ""); const std::wstring wp(path.begin(), path.end()); HINTERNET con = ses ? WinHttpConnect(ses, wh.c_str(), (INTERNET_PORT)port, 0) : nullptr, req = con ? WinHttpOpenRequest(con, L"GET", wp.c_str(), nullptr, nullptr, nullptr, secure ? WINHTTP_FLAG_SECURE : 0) : nullptr, ws = nullptr; DWORD status = 0, n = sizeof status;
    if (req && WinHttpSetOption(req, WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET, nullptr, 0) && WinHttpSendRequest(req, nullptr, 0, nullptr, 0, 0, 0) && WinHttpReceiveResponse(req, nullptr)) { WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, nullptr, &status, &n, nullptr); if (status == 101) ws = WinHttpWebSocketCompleteUpgrade(req, 0); }
    if (req) WinHttpCloseHandle(req);
    if (ws) {
      fails = 0; std::atomic<bool> alive{true};
      std::thread rx([&] { string msg; std::vector<char> b(65536); for (;;) { DWORD got = 0; WINHTTP_WEB_SOCKET_BUFFER_TYPE t; if (WinHttpWebSocketReceive(ws, b.data(), (DWORD)b.size(), &got, &t) != NO_ERROR || t == WINHTTP_WEB_SOCKET_CLOSE_BUFFER_TYPE) break; msg.append(b.data(), got); if (msg.size() > 1 << 20) break; if (t == WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE) { if (join.empty()) handle(msg); else joined_message(msg); msg.clear(); } } alive = false; SetEvent(s_wake); });
      double ping = now_ms();
      while (s_run && alive) {
        WaitForSingleObject(s_wake, 1000); std::vector<string> out; std::vector<std::shared_ptr<Guest>> old; { Lock l(s_m); out.swap(s_out); old.swap(s_old); }
        for (auto &g : old) { to_server("left " + g->id); try { g->pc->close(); } catch (...) {} }
        if (now_ms() - ping > 25000) { ping = now_ms(); out.push_back("ping"); }
        for (const string &s : out) WinHttpWebSocketSend(ws, WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE, (void *)s.data(), (DWORD)s.size());
        if (auto g = guest()) { if (g->up && now_ms() - g->heard > 8000) drop_guest("Your friend's connection was lost."); else if (!g->up && now_ms() - g->heard > 25000) drop_guest("Your friend's connection did not work. They can try again."); }
      }
      if (!join.empty() && s_run) { Lock l(s_m); if (s_state.state != ONLINE_PLAYING) { if (!s_state.message[0]) std::snprintf(s_state.message, sizeof s_state.message, "The server closed the connection. Try again."); s_state.state = ONLINE_FAILED; } }
      WinHttpWebSocketClose(ws, WINHTTP_WEB_SOCKET_SUCCESS_CLOSE_STATUS, nullptr, 0); WinHttpCloseHandle(ws); rx.join();
      if (!join.empty()) { if (con) WinHttpCloseHandle(con); break; }      /* the introduction is done, or failed */
    } else if (!join.empty()) { if (con) WinHttpCloseHandle(con); if (++fails >= 3) { set_state(ONLINE_FAILED, "The server could not be reached. Are you online?"); break; } WaitForSingleObject(s_stop, 700); continue; }
    else if (status == 409) code = random_text(6);                       /* somebody has this code */
    if (con) WinHttpCloseHandle(con); if (!s_run) break;
    if (!ws && status != 409 && ++fails >= 3 && !guest()) set_state(ONLINE_CONNECTING, "The server does not answer. Are you online? Still trying."); else if (!guest()) set_state(ONLINE_CONNECTING);
    WaitForSingleObject(s_stop, std::min(15000, 500 << std::min(fails, 5)));
  }
  if (ses) WinHttpCloseHandle(ses);
}

/* ---- picture: scaled into a fixed frame, VP8 ---- */
struct Pic { std::vector<uint8_t> px; uint32_t w = 0, h = 0; float aspect = 0, zoom = 1; double at = 0; int yuv = 0; };
static Pic s_next[2]; static int s_have;                                   /* up to two pictures wait: they can arrive in pairs */ static std::condition_variable s_cv;
static void to_yuv(const Pic &p, vpx_image_t *im, bool hd) {               /* hd: the colours of HD video (BT.709), as H.264 says it has */
  const int W = (int)im->d_w, H = (int)im->d_h; const float A = (float)W / (float)H; float sw = p.aspect > 0 ? p.aspect : (float)p.w / (float)p.h; int dw = W, dh = H;   /* fit, then grow by the allowed zoom */
  if (sw < A) { const float g = std::min(std::max(1.0f, p.zoom), A / sw); dw = std::min(W, (int)(H * sw * g + 0.5f)); dh = (int)(H * g + 0.5f); } else dh = (int)(W / sw + 0.5f);
  if (std::abs(dw - W) <= 4) dw = W; if (std::abs(dh - H) <= 4) dh = H;
  const int x0 = (W - dw) / 2, y0 = (H - dh) / 2; static std::vector<uint32_t> xs; static std::vector<uint8_t> row[2]; for (auto &r : row) r.resize((size_t)W * 4);
  xs.resize((size_t)W); for (int x = 0; x < W; x++) { const int64_t f = (int64_t)(((x - x0 + 0.5) * p.w / dw - 0.5) * 256); xs[x] = x < x0 || x >= x0 + dw ? ~0u : (uint32_t)std::clamp<int64_t>(f, 0, ((int64_t)p.w - 1) * 256); }
  const bool same = dw == W && dh == H && (int)p.w == W && (int)p.h == H;
  const auto line = [&](int y, uint8_t *o) -> const uint8_t * {
    if (y < y0 || y >= y0 + dh) { std::memset(o, 0, (size_t)W * 4); return o; } if (same) return p.px.data() + (size_t)y * W * 4;
    const int64_t f = std::clamp<int64_t>((int64_t)(((y - y0 + 0.5) * p.h / dh - 0.5) * 256), 0, ((int64_t)p.h - 1) * 256); const uint32_t fy = f & 255, iy = (uint32_t)(f >> 8); const uint8_t *a = p.px.data() + (size_t)iy * p.w * 4, *b = iy + 1 < p.h ? a + (size_t)p.w * 4 : a;
    for (int x = 0; x < W; x++) { const uint32_t q = xs[x]; if (q == ~0u) { std::memset(o + 4 * x, 0, 4); continue; } const uint32_t ix = q >> 8, fx = q & 255, n = ix + 1 < p.w ? 4 : 0; for (int k = 0; k < 3; k++) o[4 * x + k] = (uint8_t)(((a[4 * ix + k] * (256 - fx) + a[4 * ix + n + k] * fx) * (256 - fy) + (b[4 * ix + k] * (256 - fx) + b[4 * ix + n + k] * fx) * fy) >> 16); }
    return o;
  };
  const int yr = hd ? 47 : 66, yg = hd ? 157 : 129, yb = hd ? 16 : 25, ur = hd ? -26 : -38, ug = hd ? -86 : -74, vg = hd ? -102 : -94, vb = hd ? -10 : -18;
  for (int y = 0; y < H; y += 2) {
    const uint8_t *__restrict r[2] = {line(y, row[0].data()), line(y + 1, row[1].data())}; uint8_t *U = im->planes[1] + (size_t)(y / 2) * im->stride[1], *V = im->planes[2] + (size_t)(y / 2) * im->stride[2];
    for (int j = 0; j < 2; j++) { uint8_t *Y = im->planes[0] + (size_t)(y + j) * im->stride[0]; const uint8_t *s = r[j]; for (int x = 0; x < W; x++) Y[x] = (uint8_t)((yr * s[4 * x] + yg * s[4 * x + 1] + yb * s[4 * x + 2] + 4224) >> 8); }
    for (int x = 0; x < W / 2; x++) { const uint8_t *a = r[0] + 8 * x, *b = r[1] + 8 * x; const int R = a[0] + a[4] + b[0] + b[4], G = a[1] + a[5] + b[1] + b[5], B = a[2] + a[6] + b[2] + b[6]; U[x] = (uint8_t)((ur * R + ug * G + 112 * B + 131584) >> 10); V[x] = (uint8_t)((112 * R + vg * G + vb * B + 131584) >> 10); }
  }
}
static string s_hw_why; struct FilePack {                                       /* tests: ONLINE_H264FILE = ready-made pictures instead of a graphics card's */
  std::vector<std::vector<uint8_t>> au; size_t at = 0;
  bool open(const char *f) { FILE *h = std::fopen(f, "rb"); if (!h) return false; std::vector<uint8_t> d(1 << 24); d.resize(std::fread(d.data(), 1, d.size(), h)); std::fclose(h); size_t from = 0; const auto aud = [&](size_t k) { return !d[k] && !d[k + 1] && !d[k + 2] && d[k + 3] == 1 && (d[k + 4] & 31) == 9; };
    for (size_t k = 1; k + 5 < d.size(); k++) if (aud(k)) { au.emplace_back(d.begin() + (ptrdiff_t)from, d.begin() + (ptrdiff_t)k); from = k; } au.emplace_back(d.begin() + (ptrdiff_t)from, d.end()); return true; }
  void pack(bool key, std::vector<uint8_t> &o) { if (key || at >= au.size()) at = 0; o = au[at++]; }
};
static void encoding() {
  Nvenc nv; FilePack fp; const char *ff = std::getenv("ONLINE_H264FILE"); { const bool ok = ff ? fp.open(ff) : !std::getenv("ONLINE_VP8") && nv.open(1920, 1080, 8000, 60, 100); { Lock l(s_m); s_hw_why = ok ? "graphics card" : nv.why; } nv.close(); s_hw = ok ? 1 : -1; } std::vector<uint8_t> bits; int fps = 60; double last_at = 0, gap = 16.7; bool hw_open = false;
  static const int SIZE[][2] = {{1280, 720}, {960, 540}, {640, 360}}; int size = 0; vpx_codec_ctx_t enc{}; bool open = false; vpx_codec_enc_cfg_t cfg{}; vpx_image_t *im = nullptr; Pic p; int speed = 9; uint32_t since_speed = 0; uint32_t rate = 0, slow = 0, count = 0, bytes = 0; double t0 = now_ms(), avg = 0, since = t0; const double epoch = now_ms(); std::shared_ptr<Guest> last;
  SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL); s_cap_w = s_hw > 0 ? 1920 : 1280; s_cap_h = s_hw > 0 ? 1080 : 720;
  while (s_run) {
    { std::unique_lock<std::mutex> l(s_m); s_cv.wait_for(l, std::chrono::milliseconds(200), [] { return s_have || !s_run; }); if (!s_have) continue; std::swap(p, s_next[0]); std::swap(s_next[0], s_next[1]); s_have--; } s_busy = false;                  /* the next picture may already come while this one is packed */
    auto g = guest(); if (!g || !g->up || !g->video || !g->video->isOpen()) continue;
    const double a = now_ms(); if (g != last) { last = g; s_key = true; rate = 0; if (hw_open) { nv.close(); hw_open = false; } if (open) { vpx_codec_destroy(&enc); open = false; } }
    if (g->h264 >= 0 && g->pk->h264) {                                       /* the graphics card */
      /* The data rate goes by what the line does: packets that have to be sent again, and answers that take longer than usual. (The browsers' own guess, REMB, takes the
       * uneven time a busy PC needs per picture for a bad line and went up and down by a factor of ten.) The size stays; only a line or a screen that cannot take it for long gets a smaller one. */
      static const uint32_t SZ[][2] = {{1920, 1080}, {1600, 900}, {1280, 720}}; static double next = 0, base = 0, base_at = 0; static uint32_t packets = 0, thin = 0, fine = 0; static float want_f = 8000; static std::shared_ptr<Guest> of; static bool line_small = false;
      const uint32_t top = std::min<uint32_t>(g->cap ? g->cap.load() : 15000u, 15000u); if (of != g) { of = g; want_f = 8000; base = 0; next = a + 1500; packets = thin = fine = 0; line_small = false; g->nacks = 0; }
      if (a >= next) { int ping; { Lock l(s_m); ping = s_state.ping_ms; } next = a + 500; if (ping > 0 && (base <= 0 || ping < base || a - base_at > 30000)) { base = ping; base_at = a; } const float lost = packets > 20 ? (float)g->nacks.exchange(0) / (float)packets : 0; packets = 0; const double late = ping - base;
        want_f *= lost > 0.12f || late > 120 ? 0.75f : lost > 0.05f || late > 60 ? 0.9f : lost < 0.02f && late < 30 ? 1.05f : 1.0f; want_f = std::clamp(want_f, 1500.0f, (float)top);
        if (want_f < 2300) { fine = 0; if (++thin > 16 && !line_small) line_small = true; } else { thin = 0; if (line_small && want_f > 6000 && ++fine > 40) { line_small = false; fine = 0; } }
        if (g->slow >= 5 && g->level < 2) { g->level++; g->slow = 0; } }
      const int lv = line_small ? 2 : g->level; const uint32_t W = SZ[lv][0], H = SZ[lv][1], want = (uint32_t)want_f; s_cap_w = W; s_cap_h = H; s_format = 2;
      if (last_at && p.at > last_at && p.at - last_at < 100) gap += (p.at - last_at - gap) * 0.03; last_at = p.at; const int f = gap > 27 ? 30 : gap < 22 ? 60 : fps; if (p.yuv && (p.yuv != 2 || p.w != W || p.h != H)) continue;
      if (hw_open && !ff && nv.w != W) { nv.close(); hw_open = false; }
      bool ok = true;
      if (!hw_open) { ok = ff || nv.open(W, H, rate = want, (uint32_t)(fps = f), g->profile); hw_open = ok; s_key = true; if (ok && (!im || im->d_w != W || im->d_h != H)) { if (im) vpx_img_free(im); im = vpx_img_alloc(nullptr, VPX_IMG_FMT_I420, W, H, 32); } avg = 0; }
      else if (!ff && (f != fps || want > rate * 11 / 10 || want < rate * 19 / 20)) { ok = nv.change(rate = want, (uint32_t)(fps = f)); }
      if (ok) { if (!p.yuv) to_yuv(p, im, true); const bool key = s_key.exchange(false); if (ff) fp.pack(key, bits); else ok = nv.pack(im, p.yuv ? p.px.data() : nullptr, key, bits); packets += (uint32_t)bits.size() / 1180 + 1; }
      if (!ok) { { Lock l(s_m); s_hw_why = string("graphics card gave up: ") + nv.why; } nv.close(); hw_open = false; if (g->vp8 < 0) { drop_guest("The picture could not be packed for your friend's browser."); continue; } g->pk->h264 = false; g->vc->payloadType = (uint8_t)g->vp8; s_key = true; if (im) vpx_img_free(im); im = nullptr; rate = 0; continue; }
      static int64_t lastp = -1; const int64_t t = std::max((int64_t)((p.at - epoch) * 90), lastp + 1); lastp = t; bytes += (uint32_t)bits.size(); try { g->video->sendFrame((const std::byte *)bits.data(), bits.size(), rtc::FrameInfo((uint32_t)t)); } catch (...) {}
      avg += (now_ms() - a - avg) * 0.05; count++; s_send_kbps = rate; if (a - since >= 1000) { Lock l(s_m); s_state.fps = (int)std::lround(count * 1000 / (a - since)); s_state.kbps = (int)(bytes * 8 / (a - since)); s_state.encode_ms = (float)avg; s_state.width = (int)im->d_w; s_state.height = (int)im->d_h; count = bytes = 0; since = a; }
      continue;
    }
    const uint32_t remb = g->remb; uint32_t want = remb ? std::clamp<uint32_t>(remb / 1000 * 9 / 10, 500, 12000) : 3500; if (g->cap) want = std::min<uint32_t>(want, g->cap.load()); if (size) want = std::min<uint32_t>(want, size == 1 ? 6000 : 3000);
    if (!open) {
      vpx_codec_enc_config_default(vpx_codec_vp8_cx(), &cfg, 0); cfg.g_w = SIZE[size][0]; cfg.g_h = SIZE[size][1]; cfg.g_timebase = {1, 90000}; cfg.g_threads = (unsigned)std::clamp((int)std::thread::hardware_concurrency() / 3, 1, 4); cfg.g_lag_in_frames = 0; cfg.g_error_resilient = 0; cfg.rc_end_usage = VPX_CBR; cfg.rc_target_bitrate = rate = want;
      cfg.rc_min_quantizer = 4; cfg.rc_max_quantizer = 56; cfg.rc_undershoot_pct = 100; cfg.rc_overshoot_pct = 15; cfg.rc_buf_initial_sz = 200; cfg.rc_buf_optimal_sz = 250; cfg.rc_buf_sz = 400; cfg.rc_dropframe_thresh = 0; cfg.kf_mode = VPX_KF_DISABLED;
      if (vpx_codec_enc_init(&enc, vpx_codec_vp8_cx(), &cfg, 0) != VPX_CODEC_OK) { set_state(ONLINE_FAILED, "The video encoder did not start."); s_busy = false; return; }
      vpx_codec_control(&enc, VP8E_SET_CPUUSED, -speed); vpx_codec_control(&enc, VP8E_SET_STATIC_THRESHOLD, 100); vpx_codec_control(&enc, VP8E_SET_TOKEN_PARTITIONS, 2); vpx_codec_control(&enc, VP8E_SET_NOISE_SENSITIVITY, 0); vpx_codec_control(&enc, VP8E_SET_MAX_INTRA_BITRATE_PCT, 600);
      if (im) vpx_img_free(im); im = vpx_img_alloc(nullptr, VPX_IMG_FMT_I420, cfg.g_w, cfg.g_h, 32); open = true; s_key = true; avg = 0; slow = 0;
    } else if (want > rate * 21 / 20 || want < rate * 19 / 20) { cfg.rc_target_bitrate = rate = want; vpx_codec_enc_config_set(&enc, &cfg); }
    s_cap_w = cfg.g_w; s_cap_h = cfg.g_h; s_format = 1; if (p.yuv && (p.yuv != 1 || p.w != cfg.g_w || p.h != cfg.g_h)) continue;
    if (p.yuv) { const uint8_t *q = p.px.data(); for (uint32_t y = 0; y < p.h; y++) std::memcpy(im->planes[0] + (size_t)y * im->stride[0], q + (size_t)y * p.w, p.w); q += (size_t)p.w * p.h; for (uint32_t y = 0; y < p.h / 2; y++) { const uint8_t *__restrict c = q + (size_t)y * p.w; uint8_t *__restrict u = im->planes[1] + (size_t)y * im->stride[1], *__restrict v = im->planes[2] + (size_t)y * im->stride[2]; for (uint32_t x = 0; x < p.w / 2; x++) { u[x] = c[2 * x]; v[x] = c[2 * x + 1]; } } }
    else to_yuv(p, im, false); s_send_kbps = rate; const int64_t pts = (int64_t)((p.at - epoch) * 90); static int64_t lastp = -1; const int64_t t = std::max(pts, lastp + 1); lastp = t; const bool key = s_key.exchange(false);
    if (vpx_codec_encode(&enc, im, t, 1500, key ? VPX_EFLAG_FORCE_KF : 0, VPX_DL_REALTIME) == VPX_CODEC_OK) {
      vpx_codec_iter_t it = nullptr; while (const vpx_codec_cx_pkt_t *k = vpx_codec_get_cx_data(&enc, &it)) if (k->kind == VPX_CODEC_CX_FRAME_PKT) { bytes += (uint32_t)k->data.frame.sz; try { g->video->sendFrame((const std::byte *)k->data.frame.buf, k->data.frame.sz, rtc::FrameInfo((uint32_t)t)); } catch (...) {} }
    }
    const double ms = now_ms() - a; avg += (ms - avg) * 0.05; count++;
    if (++since_speed > 40) {                                               /* a busy PC: pack faster (a little less sharp) before making the picture smaller */
      const int s = avg > 10 ? std::min(16, speed + (avg > 13 ? 3 : 1)) : avg < 6.5 ? std::max(8, speed - 1) : speed; if (s != speed) { speed = s; vpx_codec_control(&enc, VP8E_SET_CPUUSED, -speed); } since_speed = 0;
    }
    if (avg > 15 && speed == 16 && ++slow > 180 && size < 2) { size++; vpx_codec_destroy(&enc); open = false; } else if (avg <= 15) slow = 0;        /* this PC cannot keep up: a smaller picture */
    if (a - since >= 1000) { Lock l(s_m); s_state.fps = (int)std::lround(count * 1000 / (a - since)); s_state.kbps = (int)(bytes * 8 / (a - since)); s_state.encode_ms = (float)avg; s_state.width = (int)cfg.g_w; s_state.height = (int)cfg.g_h; count = bytes = 0; since = a; }
  }
  if (open) vpx_codec_destroy(&enc); if (im) vpx_img_free(im);
}

/* ---- the other side: receiving a friend's game ---- */
static uint32_t rd32(const uint8_t *p) { return (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3]; }
static void wr32(std::vector<uint8_t> &b, uint32_t v) { for (int k = 24; k >= 0; k -= 8) b.push_back((uint8_t)(v >> k)); }
struct Rx {
  std::shared_ptr<rtc::PeerConnection> pc; std::shared_ptr<rtc::Track> video, audio; std::shared_ptr<rtc::DataChannel> dc; std::atomic<bool> up{false}, offered{false}; std::atomic<double> heard{0}; double since = 0;
  std::mutex m; std::condition_variable cv; std::vector<std::pair<double, rtc::binary>> in, in_audio;                                  /* packets as they come */
};
static std::shared_ptr<Rx> s_rx; static std::thread s_dec; static std::shared_ptr<Rx> rx() { Lock l(s_m); return s_rx; }
static std::mutex s_out_m; static std::vector<uint8_t> s_pic[3]; static uint32_t s_pic_w, s_pic_h; static bool s_pic_new; static std::vector<int16_t> s_pcm; static std::atomic<int> s_rtt{0};
static void got_tags(const rtc::binary &b) {                               /* 6, which are on, x1 y1 x2 y2 (2 each, 1/10000), looks (8), length and name of player 1, then of player 2 */
  const uint8_t *p = (const uint8_t *)b.data(); OnlineTags t{}; for (int k = 0; k < 2; k++) { t.on[k] = p[1] >> k & 1; t.x[k] = (float)(int16_t)(p[2 + 4 * k] << 8 | p[3 + 4 * k]) / 10000; t.y[k] = (float)(int16_t)(p[4 + 4 * k] << 8 | p[5 + 4 * k]) / 10000; }
  size_t o = 10; for (int k = 0; k < 2 && o + 9 <= b.size(); k++) { std::memcpy(&t.style[k], p + o, 8); o += 8; const size_t n = p[o++]; if (o + n > b.size()) break; std::snprintf(t.name[k], sizeof t.name[k], "%s", clean((const char *)p + o, n).c_str()); o += n; } Lock l(s_m); s_tags = t;
}
static void fail(const string &t) { Lock l(s_m); if (s_state.state == ONLINE_FAILED) return; s_state.state = ONLINE_FAILED; std::snprintf(s_state.message, sizeof s_state.message, "%s", t.c_str()); }
static std::atomic<bool> s_mf{false};                                       /* this Windows decodes H.264 (tried out before the offer goes) */
static void joined_message(const string &m) {
  const size_t nl = m.find('\n'); const string head = m.substr(0, nl), rest = nl == string::npos ? "" : m.substr(nl + 1);
  if (head == "nohost") fail("No game with that code is waiting. Check the code with your friend."); else if (head == "left") fail("Your friend ended the game.");
  else if (head.rfind("ice ", 0) == 0) {
    auto r = std::make_shared<Rx>(); std::weak_ptr<Rx> w = r; rtc::Configuration c; c.iceServers.emplace_back("stun:stun.cloudflare.com:3478"); c.iceServers.emplace_back("stun:stun.l.google.com:19302"); c.disableAutoNegotiation = true; r->pc = std::make_shared<rtc::PeerConnection>(c); r->since = now_ms();
    { Lock l(s_m); s_rx = r; s_state.state = ONLINE_JOINING; s_state.message[0] = 0; }
    const auto offer = [w] { auto r = w.lock(); if (!r || r->offered.exchange(true)) return; if (auto d = r->pc->localDescription()) to_server("offer\n" + string(*d)); };
    r->pc->onGatheringStateChange([offer](rtc::PeerConnection::GatheringState s) { if (s == rtc::PeerConnection::GatheringState::Complete) offer(); });
    r->pc->onStateChange([w](rtc::PeerConnection::State s) { auto r = w.lock(); if (!r || rx() != r) return; if (s == rtc::PeerConnection::State::Failed) fail(r->up ? "The connection was lost." : "Your two networks would not connect directly."); });
    rtc::Description::Video v("video", rtc::Description::Direction::RecvOnly); if (s_mf) v.addH264Codec(102, "profile-level-id=64002a;packetization-mode=1;level-asymmetry-allowed=1"); v.addVP8Codec(96); r->video = r->pc->addTrack(v); rtc::Description::Audio a("audio", rtc::Description::Direction::RecvOnly); a.addAudioCodec(63, "red", "111/111"); a.addOpusCodec(111, "minptime=10;stereo=1;sprop-stereo=1;maxaveragebitrate=510000"); r->audio = r->pc->addTrack(a);
    r->video->onMessage([w](rtc::binary b) { if (auto r = w.lock()) { { Lock l(r->m); if (r->in.size() < 4000) r->in.emplace_back(now_ms(), std::move(b)); } r->cv.notify_one(); } }, [](string) {});
    r->audio->onMessage([w](rtc::binary b) { if (auto r = w.lock()) { Lock l(r->m); if (r->in_audio.size() < 500) r->in_audio.emplace_back(now_ms(), std::move(b)); } }, [](string) {});
    rtc::DataChannelInit di; di.reliability.unordered = true; di.reliability.maxRetransmits = 0; r->dc = r->pc->createDataChannel("pad", di);
    r->dc->onOpen([w] { auto r = w.lock(); if (!r) return; r->heard = now_ms(); r->up = true; Lock l(s_m); s_state.state = ONLINE_PLAYING; s_state.message[0] = 0; });
    r->dc->onMessage([w](rtc::binary b) { auto r = w.lock(); if (r && b.size() >= 28 && b[0] == std::byte(6)) return got_tags(b); if (!r || b.size() < 6 || b[0] != std::byte(2)) return; const uint8_t *p = (const uint8_t *)b.data(); r->heard = now_ms(); const int ms = (int)((uint32_t)(int64_t)now_ms() - rd32(p + 1)), old = s_rtt; if (ms >= 0 && ms < 10000) s_rtt = old ? (old * 7 + ms * 3) / 10 : ms; Lock l(s_m); s_state.ping_ms = s_rtt; s_state.paused = p[5] & 1; }, [](string) {});
    r->pc->setLocalDescription(rtc::Description::Type::Offer); std::thread([offer] { Sleep(1500); offer(); }).detach();
  } else if (head == "answer") {
    if (rest == "full") return fail("Somebody else is already playing as player 2."); if (rest == "error") return fail("The game could not take this connection."); auto r = rx(); if (!r) return;
    try { r->pc->setRemoteDescription(rtc::Description(rest, "answer")); } catch (const std::exception &e) { fail(e.what()); }
  }
}
static void to_rgba(const vpx_image_t *im, std::vector<uint8_t> &o) {
  const int W = (int)im->d_w, H = (int)im->d_h; o.resize((size_t)W * H * 4);
  for (int y = 0; y < H; y++) { const uint8_t *Y = im->planes[0] + (size_t)y * im->stride[0], *U = im->planes[1] + (size_t)(y / 2) * im->stride[1], *V = im->planes[2] + (size_t)(y / 2) * im->stride[2]; uint8_t *d = o.data() + (size_t)y * W * 4;
    for (int x = 0; x < W; x++, d += 4) { const int l = 298 * (Y[x] - 16) + 128, u = U[x >> 1] - 128, v = V[x >> 1] - 128, r = (l + 409 * v) >> 8, g = (l - 100 * u - 208 * v) >> 8, b = (l + 516 * u) >> 8; d[0] = (uint8_t)std::clamp(r, 0, 255); d[1] = (uint8_t)std::clamp(g, 0, 255); d[2] = (uint8_t)std::clamp(b, 0, 255); d[3] = 255; } }
}
static void nv12_rgba(const uint8_t *y0, const uint8_t *uv0, uint32_t st, uint32_t W, uint32_t H, std::vector<uint8_t> &o) {           /* BT.709 */
  o.resize((size_t)W * H * 4); const auto part = [&](uint32_t a, uint32_t b) { for (uint32_t y = a; y < b; y++) { const uint8_t *__restrict Y = y0 + (size_t)y * st, *__restrict C = uv0 + (size_t)(y / 2) * st; uint8_t *__restrict d = o.data() + (size_t)y * W * 4;
    for (uint32_t x = 0; x + 1 < W; x += 2) { const int u = C[x] - 128, v = C[x + 1] - 128, r = 459 * v, g = 55 * u + 136 * v, bl = 541 * u; for (uint32_t k = 0; k < 2; k++) { const int l = 298 * (Y[x + k] - 16) + 128; uint8_t *q = d + 4 * (x + k); q[0] = (uint8_t)std::clamp((l + r) >> 8, 0, 255); q[1] = (uint8_t)std::clamp((l - g) >> 8, 0, 255); q[2] = (uint8_t)std::clamp((l + bl) >> 8, 0, 255); q[3] = 255; } } } };
  std::thread t(part, 0, H / 2); part(H / 2, H); t.join();
}
static void receiving() {
  vpx_codec_ctx_t dec{}; vpx_codec_dec_cfg_t dc{}; dc.threads = (unsigned)std::clamp((int)std::thread::hardware_concurrency() / 2, 1, 4); if (vpx_codec_dec_init(&dec, vpx_codec_vp8_dx(), &dc, 0) != VPX_CODEC_OK) return fail("The video decoder did not start.");
  int e; OpusDecoder *op = opus_decoder_create(48000, 2, &e); struct Pkt { double at; rtc::binary b; size_t off, len; uint32_t ts; bool start, mark, key, h264; }; std::map<int64_t, Pkt> q; std::map<int64_t, double> asked; int64_t next = -1, top = -1, atop = -1; bool need_key = true; double named = 0, pli = 0, tick = 0, ping = 0, second = now_ms(), missing_since = 0; uint32_t ssrc = 0;
  uint32_t got = 0, lost = 0, shown = 0, bytes = 0, est = 12000000, all_lost = 0; double base = 1e18, delay = 0; std::vector<double> bases; std::shared_ptr<Rx> last; rtc::binary frame;
  const auto unwrap = [](int64_t ref, uint16_t s) { if (ref < 0) return (int64_t)s + 65536; return ref + (int16_t)(s - (uint16_t)ref); };
  const auto rtcp = [&](Rx &r, uint8_t fmt, uint8_t pt, const std::vector<uint8_t> &rest) { std::vector<uint8_t> b{(uint8_t)(0x80 | fmt), pt, 0, 0}; wr32(b, 1); b.insert(b.end(), rest.begin(), rest.end()); const size_t n = b.size() / 4 - 1; b[2] = (uint8_t)(n >> 8); b[3] = (uint8_t)n; try { if (r.video->isOpen()) r.video->send((const std::byte *)b.data(), b.size()); } catch (...) {} };
  MfDec mf; bool mf_on = false; std::vector<uint8_t> last_block;
  while (s_run) {
    auto r = rx(); if (!r) { Sleep(5); continue; } if (r != last) { last = r; q.clear(); next = top = atop = -1; need_key = true; }
    std::vector<std::pair<double, rtc::binary>> in, ina; { std::unique_lock<std::mutex> l(r->m); r->cv.wait_for(l, std::chrono::milliseconds(4), [&] { return !r->in.empty(); }); in.swap(r->in); ina.swap(r->in_audio); }
    const double now = now_ms();
    for (auto &[at, b] : in) {                                              /* RTP: header, then the VP8 descriptor */
      const uint8_t *p = (const uint8_t *)b.data(); size_t n = b.size(); if (n < 13 || (p[1] >= 200 && p[1] < 208)) continue; const bool mark = p[1] & 0x80; const uint16_t s16 = (uint16_t)(p[2] << 8 | p[3]); const uint32_t ts = rd32(p + 4); ssrc = rd32(p + 8);
      size_t o = 12 + 4 * (p[0] & 15); if (p[0] & 0x10) { if (o + 4 > n) continue; o += 4 + 4 * (size_t)(p[o + 2] << 8 | p[o + 3]); } if (p[0] & 0x20) n -= std::min<size_t>(n, p[n - 1]); if (o >= n) continue;
      const bool h264 = (p[1] & 127) == 102; bool start, key; if (h264) { const uint8_t d = p[o]; const int k = d & 31; if (k == 28 && o + 2 >= n) continue; start = k != 28 || (p[o + 1] & 0x80); key = k == 7; } else {
      const uint8_t d = p[o++]; start = (d & 0x1f) == 0x10; if (d & 0x80) { if (o >= n) continue; const uint8_t x = p[o++]; if (x & 0x80) { if (o >= n) continue; o += p[o] & 0x80 ? 2 : 1; } if (x & 0x40) o++; if (x & 0x30) o++; } if (o >= n) continue; key = start && !(p[o] & 1); }
      const int64_t s = unwrap(top, s16); got++; bytes += (uint32_t)b.size(); const double lag = at - (double)ts / 90; base = std::min(base, lag); delay += (lag - base - delay) * 0.02; if (s > top) top = s; asked.erase(s); if (next >= 0 && s < next) continue; q.emplace(s, Pkt{at, std::move(b), o, n - o, ts, start, mark, key, h264});
    }
    for (bool more = true; more;) {                                         /* whole pictures, in order */
      more = false; if (need_key) { int64_t k = -1; for (auto &[s, p] : q) if (p.key) k = s; if (k < 0) break; q.erase(q.begin(), q.lower_bound(k)); next = k; }
      auto it = q.find(next); if (it == q.end()) break; if (!it->second.start) { need_key = true; continue; }
      int64_t s = next; frame.clear(); const uint32_t ts = it->second.ts; const bool h264 = it->second.h264; bool whole = false; for (; it != q.end() && it->first == s && it->second.ts == ts; ++it, s++) { const Pkt &p = it->second; size_t f = p.off, l = p.len; if (p.h264) { const uint8_t *q = (const uint8_t *)p.b.data() + f; const auto code = [&](uint8_t h) { for (uint8_t x : {(uint8_t)0, (uint8_t)0, (uint8_t)0, (uint8_t)1, h}) frame.push_back(std::byte(x)); }; if ((q[0] & 31) == 28) { if (q[1] & 0x80) code((uint8_t)((q[0] & 0xe0) | (q[1] & 31))); f += 2; l -= 2; } else { code(q[0]); f++; l--; } } frame.insert(frame.end(), p.b.begin() + (ptrdiff_t)f, p.b.begin() + (ptrdiff_t)(f + l)); if (p.mark) { whole = true; s++; break; } } if (!whole) break;
      need_key = false; q.erase(q.begin(), q.lower_bound(s)); next = s; missing_since = 0; more = true;
      if (h264) {
        bool got_one = false; if (!mf_on && !(mf_on = mf.open())) { fail(string("Windows could not show the picture: ") + mf.why); break; }
        const bool ok = mf.unpack((const uint8_t *)frame.data(), frame.size(), got_one, [&](const uint8_t *y, const uint8_t *uv, uint32_t st, uint32_t W, uint32_t H) { nv12_rgba(y, uv, st, W, H, s_pic[0]); Lock l(s_out_m); s_pic[0].swap(s_pic[1]); s_pic_w = W; s_pic_h = H; s_pic_new = true; shown++; });
        if (!ok) { need_key = true; mf.close(); mf_on = false; } continue;
      }
      if (vpx_codec_decode(&dec, (const uint8_t *)frame.data(), (unsigned)frame.size(), nullptr, 0) != VPX_CODEC_OK) { need_key = true; continue; }
      vpx_codec_iter_t i = nullptr; if (const vpx_image_t *im = vpx_codec_get_frame(&dec, &i)) { to_rgba(im, s_pic[0]); Lock l(s_out_m); s_pic[0].swap(s_pic[1]); s_pic_w = im->d_w; s_pic_h = im->d_h; s_pic_new = true; shown++; }
    }
    if (r->up && next >= 0 && top >= next) {                                /* holes: ask again, and give up on what is too late */
      std::vector<uint8_t> f; int holes = 0; for (int64_t s = next; s <= top && holes < 200; s++) if (!q.count(s)) { auto [a, fresh] = asked.emplace(s, 0); if (fresh) { lost++; all_lost++; } if (now - a->second > std::max(12.0, s_rtt * 1.2)) { a->second = now; const uint16_t v = (uint16_t)s; if (f.empty()) { wr32(f, ssrc); } f.push_back((uint8_t)(v >> 8)); f.push_back((uint8_t)v); f.push_back(0); f.push_back(0); } holes++; }
      if (!f.empty()) rtcp(*r, 1, 205, f); if (holes) { if (!missing_since) missing_since = now; else if (now - missing_since > 120 + 2.5 * s_rtt) { need_key = true; missing_since = 0; } } else missing_since = 0; asked.erase(asked.begin(), asked.lower_bound(next));
    }
    if (r->up && need_key && now - pli > 200 + s_rtt) { pli = now; std::vector<uint8_t> f; wr32(f, ssrc); rtcp(*r, 1, 206, f); }
    for (auto &[at, b] : ina) {
      const uint8_t *p = (const uint8_t *)b.data(); const size_t n = b.size(), o = n < 13 ? n : 12 + 4 * (size_t)(p[0] & 15) + (p[0] & 0x10 ? 4 + 4 * (size_t)(p[12 + 4 * (p[0] & 15) + 2] << 8 | p[12 + 4 * (p[0] & 15) + 3]) : 0); if (o >= n || (p[1] >= 200 && p[1] < 208)) continue;
      const int64_t s = unwrap(atop, (uint16_t)(p[2] << 8 | p[3])); if (atop >= 0 && s <= atop) continue; int16_t pcm[2 * 5760]; struct Block { const uint8_t *p; int n, back; } bl[4]; int nb = 0;
      if ((p[1] & 127) == 63) { size_t q = o; bool good = true; while (q < n && p[q] & 0x80) { if (q + 4 > n || nb == 3) { good = false; break; } bl[nb].back = (p[q + 1] << 6 | p[q + 2] >> 2) / 480; bl[nb].n = (p[q + 2] & 3) << 8 | p[q + 3]; nb++; q += 4; } q++; for (int k = 0; good && k < nb; k++) { bl[k].p = p + q; q += (size_t)bl[k].n; } if (!good || q >= n) continue; bl[nb++] = {p + q, (int)(n - q), 0}; }      /* RED: earlier pieces of sound come along once more */
      else bl[nb++] = {p + o, (int)(n - o), 0};
      Lock l(s_out_m); const auto play = [&](const uint8_t *d, int k) { const int c = opus_decode(op, d, k, pcm, d ? 5760 : 480, 0); if (c > 0) s_pcm.insert(s_pcm.end(), pcm, pcm + 2 * c); };
      for (int64_t k = atop < 0 ? s : std::max(atop + 1, s - 6); k <= s; k++) { const Block *f = nullptr; for (int j = 0; j < nb; j++) if (bl[j].back == s - k && bl[j].n) f = &bl[j]; play(f ? f->p : nullptr, f ? f->n : 0); }
      atop = s; if (s_pcm.size() > 96000) s_pcm.erase(s_pcm.begin(), s_pcm.end() - 9600);
    }
    if (r->up && now - named > 1500) { named = now; string n; OnlineStyle y; { Lock l(s_m); n = s_name; y = s_style; } rtc::binary b{std::byte(5)}; for (int i = 0; i < 8; i++) b.push_back(std::byte(((const uint8_t *)&y)[i])); for (char c : n) b.push_back(std::byte((uint8_t)c)); try { if (r->dc->isOpen()) r->dc->send(b); } catch (...) {} }
    if (r->up && now - ping > 400) { ping = now; const uint32_t t = (uint32_t)(int64_t)now; rtc::binary b{std::byte(2), std::byte(t >> 24), std::byte(t >> 16 & 255), std::byte(t >> 8 & 255), std::byte(t & 255), std::byte(s_rtt >> 8 & 255), std::byte(s_rtt & 255)}; try { if (r->dc->isOpen()) r->dc->send(b); } catch (...) {} }
    if (r->up && now - tick > 500) {                                        /* how much fits: down when packets are lost or pile up, else slowly up */
      const double share = got + lost ? (double)lost / (got + lost) : 0; if (share > 0.04 || delay > 45 + s_rtt * 0.3) est = (uint32_t)(est * 0.8); else if (share < 0.01 && delay < 20) est = (uint32_t)(est * 1.06); est = std::clamp(est, 700000u, 24000000u); bases.push_back(base); if (bases.size() > 20) bases.erase(bases.begin()); base = 1e18;
      if (bases.size() == 20) base = *std::min_element(bases.begin() + 1, bases.end()) + 0.5; else base = *std::min_element(bases.begin(), bases.end());      /* clocks drift apart */
      uint32_t ex = 0, ma = est; while (ma > 0x3ffff) { ma >>= 1; ex++; } std::vector<uint8_t> f; wr32(f, 0); wr32(f, 0x52454d42); wr32(f, 1u << 24 | ex << 18 | ma); wr32(f, ssrc); rtcp(*r, 15, 206, f); got = lost = 0; tick = now;
    }
    if (now - second >= 1000) { Lock l(s_m); s_state.fps = (int)std::lround(shown * 1000 / (now - second)); s_state.kbps = (int)(bytes * 8 / (now - second)); s_state.lost = all_lost; { Lock k(s_out_m); s_state.width = (int)s_pic_w; s_state.height = (int)s_pic_h; } shown = bytes = 0; second = now; }
    if (r->up ? now - r->heard > 6000 : now - r->since > 25000) fail(r->up ? "The connection was lost." : "Connecting took too long. Try again.");
  }
  vpx_codec_destroy(&dec); opus_decoder_destroy(op);
}
/* ---- what view.dll calls ---- */
void online_name(const char *m, const OnlineStyle *y) { const string n = clean(m, std::strlen(m)); Lock l(s_m); s_name = n; s_style = *y; }
void online_tags(OnlineTags *t, int set) {
  if (!set) { Lock l(s_m); *t = s_tags; return; }
  { Lock l(s_m); std::snprintf(t->name[0], sizeof t->name[0], "%s", s_name.c_str()); std::snprintf(t->name[1], sizeof t->name[1], "%s", s_their_name.c_str()); t->style[0] = s_style; t->style[1] = s_their_style; }
  auto g = guest(); if (!s_run || !g || !g->up || !g->dc) return; rtc::binary b{std::byte(6), std::byte((t->on[0] ? 1 : 0) | (t->on[1] ? 2 : 0))};
  for (int k = 0; k < 2; k++) for (float f : {t->x[k], t->y[k]}) { const int v = (int)std::lround(std::clamp(f, -3.0f, 3.0f) * 10000); b.push_back(std::byte(v >> 8 & 255)); b.push_back(std::byte(v & 255)); }
  for (int k = 0; k < 2; k++) { for (int i = 0; i < 8; i++) b.push_back(std::byte(((const uint8_t *)&t->style[k])[i])); const size_t n = std::strlen(t->name[k]); b.push_back(std::byte(n)); for (size_t i = 0; i < n; i++) b.push_back(std::byte((uint8_t)t->name[k][i])); }
  try { if (g->dc->isOpen()) g->dc->send(std::move(b)); } catch (...) {}
}
int online_host(const char *server, int secure) {
  if (s_run) return 1; WSADATA w; WSAStartup(0x202, &w); rtc::InitLogger(std::getenv("ONLINE_DEBUG") ? rtc::LogLevel::Debug : rtc::LogLevel::Error); if (!s_wake) { s_wake = CreateEventA(nullptr, FALSE, FALSE, nullptr); s_stop = CreateEventA(nullptr, TRUE, FALSE, nullptr); } ResetEvent(s_stop);
  { Lock l(s_m); s_state = OnlineState{}; s_state.state = ONLINE_CONNECTING; s_have = 0; s_out.clear(); } s_busy = false; s_run = 1; s_joining = false; s_sig = std::thread(signalling, string(server), secure != 0, string()); s_enc = std::thread(encoding); return 1;
}
int online_join(const char *server, int secure, const char *code) {
  online_stop(); WSADATA w; WSAStartup(0x202, &w); rtc::InitLogger(std::getenv("ONLINE_DEBUG") ? rtc::LogLevel::Debug : rtc::LogLevel::Error); if (!s_wake) { s_wake = CreateEventA(nullptr, FALSE, FALSE, nullptr); s_stop = CreateEventA(nullptr, TRUE, FALSE, nullptr); } ResetEvent(s_stop);
  { Lock l(s_m); s_state = OnlineState{}; s_state.state = ONLINE_CONNECTING; s_state.joining = 1; std::snprintf(s_state.code, sizeof s_state.code, "%s", code); s_out.clear(); s_tags = OnlineTags{}; } { Lock l(s_out_m); s_pic_new = false; s_pcm.clear(); } s_rtt = 0;
  { std::thread([] { MfDec m; const bool ok = !std::getenv("ONLINE_VP8") && m.works(); s_mf = ok; Lock l(s_m); s_mf_why = m.why; }).join(); } s_joining = true; s_run = 1; s_sig = std::thread(signalling, string(server), secure != 0, string(code)); s_dec = std::thread(receiving); return 1;
}
int online_picture(const uint8_t **px, uint32_t *w, uint32_t *h) { Lock l(s_out_m); if (!s_pic_new) return 0; s_pic_new = false; s_pic[1].swap(s_pic[2]); *px = s_pic[2].data(); *w = s_pic_w; *h = s_pic_h; return 1; }
uint32_t online_sound(int16_t *lr, uint32_t max) { Lock l(s_out_m); const uint32_t n = std::min<uint32_t>(max, (uint32_t)s_pcm.size() / 2); std::memcpy(lr, s_pcm.data(), (size_t)n * 4); s_pcm.erase(s_pcm.begin(), s_pcm.begin() + n * 2); return n; }
void online_send_pad(const uint32_t p[7]) {
  auto r = rx(); if (!s_run || !r || !r->up) return; static uint16_t seq; seq++; rtc::binary b{std::byte(1), std::byte(seq >> 8), std::byte(seq & 255), std::byte(p[0] >> 8 & 255), std::byte(p[0] & 255)}; for (int k = 1; k < 7; k++) b.push_back(std::byte(p[k] & 255)); try { if (r->dc->isOpen()) r->dc->send(std::move(b)); } catch (...) {}
}
void online_stop(void) {
  if (!s_run) return; if (auto g = guest()) { to_server("left " + g->id); Sleep(50); } s_run = 0; SetEvent(s_stop); SetEvent(s_wake); s_cv.notify_all(); if (s_sig.joinable()) s_sig.join(); if (s_enc.joinable()) s_enc.join(); if (s_dec.joinable()) s_dec.join(); s_joining = false;
  { std::shared_ptr<Rx> r; { Lock l(s_m); r.swap(s_rx); } if (r) try { r->pc->close(); } catch (...) {} }
  std::shared_ptr<Guest> g; std::vector<std::shared_ptr<Guest>> old; { Lock l(s_m); g.swap(s_guest); old.swap(s_old); s_state = OnlineState{}; } if (g) old.push_back(g); for (auto &x : old) try { x->pc->close(); } catch (...) {}
}
void online_state(OnlineState *o) { Lock l(s_m); *o = s_state; }
int online_wants(void) { if (!s_run || s_busy || s_joining) return 0; auto g = guest(); return g && g->up; }
static void take(const uint8_t *px, size_t bytes, uint32_t w, uint32_t h, float aspect, float zoom, int yuv) {
  static Pic n; n.px.resize(bytes); std::memcpy(n.px.data(), px, bytes); n.w = w; n.h = h; n.aspect = aspect; n.zoom = zoom; n.yuv = yuv; n.at = now_ms();
  { Lock l(s_m); if (s_have == 2) { std::swap(s_next[0], s_next[1]); s_have = 1; } std::swap(s_next[s_have], n); s_busy = ++s_have == 2; } s_cv.notify_one();
}
void online_frame(const uint8_t *px, uint32_t w, uint32_t h, float aspect, float zoom) {
  if (!s_run || !w || !h) return; { auto g = guest(); if (!g || !g->up) return; }
  take(px, (size_t)w * h * 4, w, h, aspect, zoom, 0);
}
void online_frame_yuv(const uint8_t *nv12, uint32_t w, uint32_t h, int kind) { if (!s_run || !w || !h) return; { auto g = guest(); if (!g || !g->up) return; } take(nv12, (size_t)w * h * 3 / 2, w, h, (float)w / (float)h, 1, kind); }
/* to 48 kHz: 32 points of a windowed sinc, 512 steps between two samples */
struct Resample {
  static constexpr int T = 32, P = 512; std::vector<float> k, in; double pos = 0; uint32_t rate = 0;
  static double bessel(double x) { double s = 1, t = 1; for (int i = 1; i < 30; i++) { t *= x / 2 / i; s += t * t; } return s; }
  void start(uint32_t r) { rate = r; pos = 0; in.assign((size_t)T * 2, 0); k.resize((size_t)(P + 1) * T); const double cut = std::min(1.0, 48000.0 / r) * 0.95; for (int p = 0; p <= P; p++) { double sum = 0; for (int t = 0; t < T; t++) { const double x = t - (T / 2 - 1) - (double)p / P, a = 3.14159265358979 * x * cut, w = x / (T / 2); k[(size_t)p * T + t] = (float)((std::fabs(a) < 1e-9 ? 1 : std::sin(a) / a) * (std::fabs(w) < 1 ? bessel(8 * std::sqrt(1 - w * w)) / bessel(8) : 0)); sum += k[(size_t)p * T + t]; } for (int t = 0; t < T; t++) k[(size_t)p * T + t] /= (float)sum; } }
  void run(const int16_t *lr, uint32_t n, std::vector<float> &out) {
    for (uint32_t i = 0; i < n * 2; i++) in.push_back(lr[i] / 32768.0f); const size_t have = in.size() / 2; const double step = rate / 48000.0;
    if (rate == 48000) { out.insert(out.end(), in.begin() + T * 2, in.end()); in.resize((size_t)T * 2); return; }
    for (; (size_t)pos + T <= have; pos += step) { const size_t i = (size_t)pos; const float f = (float)(pos - (double)i) * P; const int p = std::min((int)f, P - 1); const float m = f - (float)p; const float *a = &k[(size_t)p * T], *b = a + T, *s = &in[2 * i]; float L = 0, R = 0; for (int t = 0; t < T; t++) { const float c = a[t] + (b[t] - a[t]) * m; L += c * s[2 * t]; R += c * s[2 * t + 1]; } out.push_back(L); out.push_back(R); }
    const size_t used = std::min((size_t)pos, have); in.erase(in.begin(), in.begin() + (ptrdiff_t)(used * 2)); pos -= (double)used;
  }
};
void online_audio(const int16_t *lr, uint32_t frames, uint32_t rate) {
  auto g = guest(); if (!s_run || !g || !g->up || !g->audio || !g->audio->isOpen() || !rate) return;
  static OpusEncoder *enc; static Resample rs; static std::vector<float> pcm; static uint32_t ts; static double clock; static std::shared_ptr<Guest> last; static std::vector<uint8_t> spare[2]; static int slow = -1;
  if (!enc) { int e; enc = opus_encoder_create(48000, 2, OPUS_APPLICATION_AUDIO, &e); if (!enc) return; opus_encoder_ctl(enc, OPUS_SET_COMPLEXITY(10)); opus_encoder_ctl(enc, OPUS_SET_SIGNAL(OPUS_SIGNAL_MUSIC)); opus_encoder_ctl(enc, OPUS_SET_MAX_BANDWIDTH(OPUS_BANDWIDTH_FULLBAND)); opus_encoder_ctl(enc, OPUS_SET_BANDWIDTH(OPUS_BANDWIDTH_FULLBAND)); opus_encoder_ctl(enc, OPUS_SET_VBR_CONSTRAINT(1)); }
  static constexpr float LOUD = 1.9f; static float gain = LOUD;               /* the game is mixed quietly */
  if (g != last || rate != rs.rate) { last = g; rs.start(rate); pcm.clear(); clock = 0; gain = LOUD; spare[0].clear(); spare[1].clear(); }
  if (const int s = s_send_kbps && s_send_kbps < 1800; s != slow) { slow = s; opus_encoder_ctl(enc, OPUS_SET_BITRATE(s ? 128000 : 320000)); }
  rs.run(lr, frames, pcm); size_t p = 0; uint8_t pkt[1500];
  const auto peak = [&](size_t at) { float m = 1e-4f; for (int i = 0; i < 960; i++) m = std::max(m, std::fabs(pcm[at + (size_t)i])); return m; };
  for (; p + 1920 <= pcm.size(); p += 960) {                                /* 10 ms at a time, always looking 10 ms ahead: a loud moment is met with an even, early turn-down, and the level comes back over seconds, unheard */
    const double t = now_ms(); if (!clock || std::fabs(t - clock) > 150) { if (clock) ts += (uint32_t)std::max(0.0, (t - clock) * 48); clock = t; }           /* the game stood still for a while */
    { const float to = std::min({LOUD, 0.96f / peak(p), 0.96f / peak(p + 960), gain + 0.002f}), from = gain; for (int i = 0; i < 480; i++) { const float v = from + (to - from) * (float)(i + 1) / 480; pcm[p + 2 * (size_t)i] *= v; pcm[p + 2 * (size_t)i + 1] *= v; } gain = to; }
    for (int i = 0; i < 960; i++) if (!(std::fabs(pcm[p + (size_t)i]) <= 1.0f)) pcm[p + (size_t)i] = 0;                       /* the encoder never recovers from a number that is none */
    const int len = opus_encode_float(enc, &pcm[p], 480, pkt, sizeof pkt);
    if (len > 0) try {
      if (g->red >= 0) {                                                    /* RED, RFC 2198: the two pieces before this one go along again, so a lost packet is not heard */
        std::vector<uint8_t> b; const int two = slow ? 1 : 2; for (int k = two; k > 0; k--) if (const auto &x = spare[k - 1]; !x.empty() && x.size() < 1024) { const uint32_t back = 480u * (uint32_t)k; for (uint32_t v : {0x80u | (uint32_t)g->opus, back >> 6, (back & 63) << 2 | (uint32_t)x.size() >> 8, (uint32_t)x.size() & 255}) b.push_back((uint8_t)v); }
        b.push_back((uint8_t)g->opus); for (int k = two; k > 0; k--) if (const auto &x = spare[k - 1]; !x.empty() && x.size() < 1024) b.insert(b.end(), x.begin(), x.end()); b.insert(b.end(), pkt, pkt + len); g->audio->sendFrame((const std::byte *)b.data(), b.size(), rtc::FrameInfo(ts)); spare[1].swap(spare[0]); spare[0].assign(pkt, pkt + len);
      } else g->audio->sendFrame((const std::byte *)pkt, (size_t)len, rtc::FrameInfo(ts));
    } catch (...) {}
    ts += 480; clock += 10;
  }
  pcm.erase(pcm.begin(), pcm.begin() + (ptrdiff_t)p);
}
int online_pad(uint32_t p[7]) {
  auto g = guest(); if (!s_run || !g || !g->up) return 0; Lock l(s_m); if (now_ms() - s_pad_at < 1500) std::memcpy(p, s_pad, sizeof s_pad); else { p[0] = p[5] = p[6] = 0; p[1] = p[2] = p[3] = p[4] = 128; } return 1;
}
void online_paused(int on) { s_paused = on != 0; }
int online_size(uint32_t *w, uint32_t *h) { *w = s_cap_w; *h = s_cap_h; return s_format; }
void online_seen(char *t, int n) { auto g = guest(); Lock l(s_m); std::snprintf(t, (size_t)n, "%s", g ? g->seen : ""); }
void online_how(char *text, int n) { Lock l(s_m); std::snprintf(text, (size_t)n, "%s%s%s", s_hw_why.c_str(), s_mf_why.empty() ? "" : ", Windows decoder: ", s_mf_why.c_str()); }
/* Tries out this PC without a friend: moving pictures through the graphics card's encoder and Windows' decoder. */
int online_check(char *text, int n) {
  string o; const auto line = [&](const char *f, auto... v) { char t[300]; std::snprintf(t, sizeof t, f, v...); o += t; }; int good = 0;
  std::thread([&] {
    Nvenc nv; MfDec mf; const double t0 = now_ms(); const bool e = nv.open(1920, 1080, 15000, 60, 100); line("encoder %s in %.0f ms%s%s\n", e ? "ready" : "missing", now_ms() - t0, e ? "" : ": ", nv.why); const double t1 = now_ms(); const bool d = mf.works(); line("decoder %s in %.0f ms, %s\n", d ? "ready" : "missing", now_ms() - t1, mf.why); if (!e) return;
    if (d && !mf.open()) line("decoder: %s\n", mf.why); vpx_image_t *im = vpx_img_alloc(nullptr, VPX_IMG_FMT_I420, 1920, 1080, 32); Pic p; p.w = 1920; p.h = 1080; p.aspect = 16.0f / 9; p.px.resize(1920 * 1080 * 4); double tc = 0, te = 0, td = 0, err = 0; int seen = 0; size_t bytes = 0; std::vector<uint8_t> bits, back;
    for (int f = 0; f < 90; f++) {
      for (int y = 0; y < 1080; y++) for (int x = 0; x < 1920; x++) { uint8_t *q = &p.px[((size_t)y * 1920 + x) * 4]; const int X = x + f * 9, Y = y + f * 4; q[0] = (uint8_t)(128 + 100 * std::sin(X * 0.021) * std::cos(Y * 0.017)); q[1] = (uint8_t)(((X >> 5) + (Y >> 5)) & 1 ? 190 : 70); q[2] = (uint8_t)(X * 255 / 2800); q[3] = 255; }
      const double a = now_ms(); to_yuv(p, im, true); std::vector<uint8_t> nv12(1920 * 1080 * 3 / 2); for (int y = 0; y < 1080; y++) std::memcpy(&nv12[(size_t)y * 1920], im->planes[0] + (size_t)y * im->stride[0], 1920); for (int y = 0; y < 540; y++) for (int x = 0; x < 960; x++) { nv12[(size_t)(1080 + y) * 1920 + 2 * (size_t)x] = im->planes[1][(size_t)y * im->stride[1] + x]; nv12[(size_t)(1080 + y) * 1920 + 2 * (size_t)x + 1] = im->planes[2][(size_t)y * im->stride[2] + x]; }
      const double b = now_ms(); if (!nv.pack(im, f % 2 ? nv12.data() : nullptr, f == 0, bits)) { line("encoder stopped at %d: %s\n", f, nv.why); break; } const double c = now_ms(); bytes += bits.size(); bool got = false;
      if (d) { mf.unpack(bits.data(), bits.size(), got, [&](const uint8_t *y, const uint8_t *uv, uint32_t st, uint32_t W, uint32_t H) { nv12_rgba(y, uv, st, W, H, back); if (W == 1920 && H == 1080) { double s = 0; for (size_t k = 0; k < p.px.size(); k += 101) { const double v = (double)p.px[k] - back[k]; s += v * v; } err += s / (double)(p.px.size() / 101); } }); if (got) seen++; }
      const double z = now_ms(); if (f >= 10) { tc += b - a; te += c - b; td += z - c; }
    }
    line("1080p: colours %.1f ms, packing %.1f ms, unpacking %.1f ms, %.1f Mbit/s, %d of 90 pictures came back, difference %.1f dB\n", tc / 80, te / 80, td / 80, (double)bytes * 8 / 90 * 60 / 1e6, seen, seen ? 10 * std::log10(65025 / std::max(err / seen, 1e-3)) : 0); vpx_img_free(im); good = seen > 80 || !d;
  }).join();
  std::snprintf(text, (size_t)n, "%s", o.c_str()); return good;
}
