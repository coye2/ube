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
#include <vpx/vpx_encoder.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>
using std::string; using Lock = std::lock_guard<std::mutex>;
static double now_ms() { return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

static std::mutex s_m;                                                     /* guards everything below that is not atomic */
static OnlineState s_state; static std::atomic<int> s_run{0}; static std::thread s_sig, s_enc;
static void set_state(int st, const char *msg = "") { Lock l(s_m); s_state.state = st; std::snprintf(s_state.message, sizeof s_state.message, "%s", msg); }

/* ---- the friend's connection ---- */
struct Vp8Packetizer final : rtc::RtpPacketizer {                          /* RFC 7741: a descriptor with a 15-bit picture number before every piece */
  uint16_t id = 1; using RtpPacketizer::RtpPacketizer;
  std::vector<rtc::binary> fragment(rtc::binary d) override {
    std::vector<rtc::binary> out; const size_t max = 1180; id = (id + 1) & 0x7fff;
    for (size_t p = 0; p < d.size(); p += max) { const size_t n = std::min(max, d.size() - p); rtc::binary b(4 + n); b[0] = std::byte(p ? 0x80 : 0x90); b[1] = std::byte(0x80); b[2] = std::byte(0x80 | id >> 8); b[3] = std::byte(id & 255); std::memcpy(b.data() + 4, d.data() + p, n); out.push_back(std::move(b)); }
    return out;
  }
};
struct Guest {
  string id; std::shared_ptr<rtc::PeerConnection> pc; std::shared_ptr<rtc::Track> video, audio; std::shared_ptr<rtc::DataChannel> dc; std::shared_ptr<rtc::RtpPacketizationConfig> vc, ac;
  std::atomic<bool> up{false}, answered{false}; std::atomic<double> heard{0}; std::atomic<uint32_t> remb{0};
};
static std::shared_ptr<Guest> s_guest; static std::vector<std::shared_ptr<Guest>> s_old;                   /* old ones are taken down by the matching thread, not from their own callbacks */
static std::atomic<bool> s_key{true}, s_busy{false}, s_paused{false}; static std::atomic<uint32_t> s_kbits{0};
static uint32_t s_pad[7]; static uint16_t s_pad_seq; static double s_pad_at;
static std::shared_ptr<Guest> guest() { Lock l(s_m); return s_guest; }
static std::vector<string> s_out; static HANDLE s_wake;                    /* messages for the server */
static void to_server(string s) { { Lock l(s_m); s_out.push_back(std::move(s)); } SetEvent(s_wake); }

static void on_input(Guest &g, const rtc::binary &b) {
  if (b.empty()) return; const auto u = [&](size_t i) { return (uint32_t)std::to_integer<uint8_t>(b[i]); }; g.heard = now_ms();
  if (u(0) == 1 && b.size() >= 11) {                                       /* 1, number (2), buttons (2), stick x y, C-stick x y, L, R */
    const uint16_t seq = (uint16_t)(u(1) << 8 | u(2)); Lock l(s_m); if ((int16_t)(seq - s_pad_seq) <= 0 && now_ms() - s_pad_at < 1000) return;
    s_pad_seq = seq; s_pad_at = g.heard; s_pad[0] = (u(3) << 8 | u(4)) & 0x1f7f; for (int k = 0; k < 6; k++) s_pad[1 + k] = u(5 + k);
  } else if (u(0) == 2 && b.size() >= 7) {                                 /* 2, time (4): sent back at once; then the ping it worked out last (2) */
    if (g.dc && g.dc->isOpen()) { rtc::binary r(b.begin(), b.begin() + 5); r.push_back(std::byte(s_paused ? 1 : 0)); try { g.dc->send(std::move(r)); } catch (...) {} }
    Lock l(s_m); s_state.ping_ms = (int)(u(5) << 8 | u(6));
  }
}
static int ext_id(const rtc::Description::Media &m, const char *uri) { for (int id : const_cast<rtc::Description::Media &>(m).extIds()) if (auto *e = const_cast<rtc::Description::Media &>(m).extMap(id); e && e->uri == uri) return id; return 0; }
static void set_track(const std::shared_ptr<Guest> &g, std::shared_ptr<rtc::Track> t) {
  auto d = t->description(); const bool v = d.type() == "video"; const string want = v ? "VP8" : "opus"; int pt = -1;
  for (int p : d.payloadTypes()) { if (!d.hasPayloadType(p)) continue; auto *m = d.rtpMap(p); string f = m ? m->format : ""; if (pt < 0 && _stricmp(f.c_str(), want.c_str()) == 0) pt = p; else d.removeRtpMap(p); }
  if (pt < 0) { d.markRemoved(); t->setDescription(d); return; }
  if (v) d.rtpMap(pt)->removeFeedback("transport-cc");                     /* the older kind of report is enough and simple: the receiver says what fits */
  if (const int id = ext_id(d, "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01")) d.removeExtMap(id);
  const uint32_t ssrc = v ? 0x4d41474d : 0x4d41474e; d.addSSRC(ssrc, "magma", v ? "picture" : "sound", v ? "picture" : "sound"); t->setDescription(d);
  auto c = std::make_shared<rtc::RtpPacketizationConfig>(ssrc, "magma", (uint8_t)pt, v ? 90000 : 48000); std::shared_ptr<rtc::MediaHandler> pk;
  if (v) { if (const int id = ext_id(d, "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay")) { c->playoutDelayId = (uint8_t)id; c->playoutDelayMin = c->playoutDelayMax = 0; } pk = std::make_shared<Vp8Packetizer>(c); }
  else pk = std::make_shared<rtc::OpusRtpPacketizer>(c);
  pk->addToChain(std::make_shared<rtc::RtcpSrReporter>(c)); pk->addToChain(std::make_shared<rtc::RtcpNackResponder>(v ? 1024 : 128)); std::weak_ptr<Guest> w = g;
  if (v) { pk->addToChain(std::make_shared<rtc::PliHandler>([] { s_key = true; })); pk->addToChain(std::make_shared<rtc::RembHandler>([w](unsigned r) { if (auto g = w.lock()) g->remb = r; })); }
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
  { Lock l(s_m); s_guest = g; s_state.state = ONLINE_JOINING; s_state.message[0] = 0; s_pad_at = 0; }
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
static HANDLE s_stop;
static void signalling(string server, bool secure) {
  string code = random_text(6); const string key = random_text(24); const size_t colon = server.find(':'); const string host = server.substr(0, colon); const int port = colon == string::npos ? (secure ? 443 : 80) : std::atoi(server.c_str() + colon + 1); int fails = 0;
  HINTERNET ses = WinHttpOpen(L"Magma", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, nullptr, nullptr, 0); if (!ses) ses = WinHttpOpen(L"Magma", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, nullptr, nullptr, 0);
  while (s_run) {
    { Lock l(s_m); std::snprintf(s_state.code, sizeof s_state.code, "%s", code.c_str()); }
    const std::wstring wh(host.begin(), host.end()); const string path = "/magma/room/" + code + "?host=" + key; const std::wstring wp(path.begin(), path.end()); HINTERNET con = ses ? WinHttpConnect(ses, wh.c_str(), (INTERNET_PORT)port, 0) : nullptr, req = con ? WinHttpOpenRequest(con, L"GET", wp.c_str(), nullptr, nullptr, nullptr, secure ? WINHTTP_FLAG_SECURE : 0) : nullptr, ws = nullptr; DWORD status = 0, n = sizeof status;
    if (req && WinHttpSetOption(req, WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET, nullptr, 0) && WinHttpSendRequest(req, nullptr, 0, nullptr, 0, 0, 0) && WinHttpReceiveResponse(req, nullptr)) { WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, nullptr, &status, &n, nullptr); if (status == 101) ws = WinHttpWebSocketCompleteUpgrade(req, 0); }
    if (req) WinHttpCloseHandle(req);
    if (ws) {
      fails = 0; std::atomic<bool> alive{true};
      std::thread rx([&] { string msg; std::vector<char> b(65536); for (;;) { DWORD got = 0; WINHTTP_WEB_SOCKET_BUFFER_TYPE t; if (WinHttpWebSocketReceive(ws, b.data(), (DWORD)b.size(), &got, &t) != NO_ERROR || t == WINHTTP_WEB_SOCKET_CLOSE_BUFFER_TYPE) break; msg.append(b.data(), got); if (msg.size() > 1 << 20) break; if (t == WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE) { handle(msg); msg.clear(); } } alive = false; SetEvent(s_wake); });
      double ping = now_ms();
      while (s_run && alive) {
        WaitForSingleObject(s_wake, 1000); std::vector<string> out; std::vector<std::shared_ptr<Guest>> old; { Lock l(s_m); out.swap(s_out); old.swap(s_old); }
        for (auto &g : old) { to_server("left " + g->id); try { g->pc->close(); } catch (...) {} }
        if (now_ms() - ping > 25000) { ping = now_ms(); out.push_back("ping"); }
        for (const string &s : out) WinHttpWebSocketSend(ws, WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE, (void *)s.data(), (DWORD)s.size());
        if (auto g = guest()) { if (g->up && now_ms() - g->heard > 8000) drop_guest("Your friend's connection was lost."); else if (!g->up && now_ms() - g->heard > 25000) drop_guest("Your friend's connection did not work. They can try again."); }
      }
      WinHttpWebSocketClose(ws, WINHTTP_WEB_SOCKET_SUCCESS_CLOSE_STATUS, nullptr, 0); WinHttpCloseHandle(ws); rx.join();
    } else if (status == 409) code = random_text(6);                       /* somebody has this code */
    if (con) WinHttpCloseHandle(con); if (!s_run) break;
    if (!ws && status != 409 && ++fails >= 3 && !guest()) set_state(ONLINE_CONNECTING, "The server does not answer. Are you online? Still trying."); else if (!guest()) set_state(ONLINE_CONNECTING);
    WaitForSingleObject(s_stop, std::min(15000, 500 << std::min(fails, 5)));
  }
  if (ses) WinHttpCloseHandle(ses);
}

/* ---- picture: scaled into a fixed frame, VP8 ---- */
struct Pic { std::vector<uint8_t> px; uint32_t w = 0, h = 0; float aspect = 0, zoom = 1; double at = 0; };
static Pic s_next[2]; static int s_have;                                   /* up to two pictures wait: they can arrive in pairs */ static std::condition_variable s_cv;
static void to_yuv(const Pic &p, vpx_image_t *im) {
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
  for (int y = 0; y < H; y += 2) {
    const uint8_t *r[2] = {line(y, row[0].data()), line(y + 1, row[1].data())}; uint8_t *U = im->planes[1] + (size_t)(y / 2) * im->stride[1], *V = im->planes[2] + (size_t)(y / 2) * im->stride[2];
    for (int j = 0; j < 2; j++) { uint8_t *Y = im->planes[0] + (size_t)(y + j) * im->stride[0]; const uint8_t *s = r[j]; for (int x = 0; x < W; x++) Y[x] = (uint8_t)((66 * s[4 * x] + 129 * s[4 * x + 1] + 25 * s[4 * x + 2] + 4224) >> 8); }
    for (int x = 0; x < W / 2; x++) { const uint8_t *a = r[0] + 8 * x, *b = r[1] + 8 * x; const int R = a[0] + a[4] + b[0] + b[4], G = a[1] + a[5] + b[1] + b[5], B = a[2] + a[6] + b[2] + b[6]; U[x] = (uint8_t)((-38 * R - 74 * G + 112 * B + 131584) >> 10); V[x] = (uint8_t)((112 * R - 94 * G - 18 * B + 131584) >> 10); }
  }
}
static void encoding() {
  static const int SIZE[][2] = {{1280, 720}, {960, 540}, {640, 360}}; int size = 0; vpx_codec_ctx_t enc{}; bool open = false; vpx_codec_enc_cfg_t cfg{}; vpx_image_t *im = nullptr; Pic p; uint32_t rate = 0, slow = 0, count = 0, bytes = 0; double t0 = now_ms(), avg = 0, since = t0; const double epoch = now_ms(); std::shared_ptr<Guest> last;
  SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
  while (s_run) {
    { std::unique_lock<std::mutex> l(s_m); s_cv.wait_for(l, std::chrono::milliseconds(200), [] { return s_have || !s_run; }); if (!s_have) continue; std::swap(p, s_next[0]); std::swap(s_next[0], s_next[1]); s_have--; } s_busy = false;                  /* the next picture may already come while this one is packed */
    auto g = guest(); if (!g || !g->up || !g->video || !g->video->isOpen()) continue;
    const double a = now_ms(); if (g != last) { last = g; s_key = true; rate = 0; }
    const uint32_t remb = g->remb; uint32_t want = remb ? std::clamp<uint32_t>(remb / 1000 * 9 / 10, 500, 8000) : 3500; if (size) want = std::min<uint32_t>(want, size == 1 ? 6000 : 3000);
    if (!open) {
      vpx_codec_enc_config_default(vpx_codec_vp8_cx(), &cfg, 0); cfg.g_w = SIZE[size][0]; cfg.g_h = SIZE[size][1]; cfg.g_timebase = {1, 90000}; cfg.g_threads = (unsigned)std::clamp((int)std::thread::hardware_concurrency() / 3, 1, 4); cfg.g_lag_in_frames = 0; cfg.g_error_resilient = 0; cfg.rc_end_usage = VPX_CBR; cfg.rc_target_bitrate = rate = want;
      cfg.rc_min_quantizer = 4; cfg.rc_max_quantizer = 56; cfg.rc_undershoot_pct = 100; cfg.rc_overshoot_pct = 15; cfg.rc_buf_initial_sz = 200; cfg.rc_buf_optimal_sz = 250; cfg.rc_buf_sz = 400; cfg.rc_dropframe_thresh = 0; cfg.kf_mode = VPX_KF_DISABLED;
      if (vpx_codec_enc_init(&enc, vpx_codec_vp8_cx(), &cfg, 0) != VPX_CODEC_OK) { set_state(ONLINE_FAILED, "The video encoder did not start."); s_busy = false; return; }
      vpx_codec_control(&enc, VP8E_SET_CPUUSED, -10); vpx_codec_control(&enc, VP8E_SET_STATIC_THRESHOLD, 100); vpx_codec_control(&enc, VP8E_SET_TOKEN_PARTITIONS, 2); vpx_codec_control(&enc, VP8E_SET_NOISE_SENSITIVITY, 0); vpx_codec_control(&enc, VP8E_SET_MAX_INTRA_BITRATE_PCT, 600);
      if (im) vpx_img_free(im); im = vpx_img_alloc(nullptr, VPX_IMG_FMT_I420, cfg.g_w, cfg.g_h, 32); open = true; s_key = true; avg = 0; slow = 0;
    } else if (want > rate * 21 / 20 || want < rate * 19 / 20) { cfg.rc_target_bitrate = rate = want; vpx_codec_enc_config_set(&enc, &cfg); }
    to_yuv(p, im); const int64_t pts = (int64_t)((p.at - epoch) * 90); static int64_t lastp = -1; const int64_t t = std::max(pts, lastp + 1); lastp = t; const bool key = s_key.exchange(false);
    if (vpx_codec_encode(&enc, im, t, 1500, key ? VPX_EFLAG_FORCE_KF : 0, VPX_DL_REALTIME) == VPX_CODEC_OK) {
      vpx_codec_iter_t it = nullptr; while (const vpx_codec_cx_pkt_t *k = vpx_codec_get_cx_data(&enc, &it)) if (k->kind == VPX_CODEC_CX_FRAME_PKT) { bytes += (uint32_t)k->data.frame.sz; try { g->video->sendFrame((const std::byte *)k->data.frame.buf, k->data.frame.sz, rtc::FrameInfo((uint32_t)t)); } catch (...) {} }
    }
    const double ms = now_ms() - a; avg += (ms - avg) * 0.05; count++;
    if (avg > 15 && ++slow > 180 && size < 2) { size++; vpx_codec_destroy(&enc); open = false; } else if (avg <= 15) slow = 0;        /* this PC cannot keep up: a smaller picture */
    if (a - since >= 1000) { Lock l(s_m); s_state.fps = (int)std::lround(count * 1000 / (a - since)); s_state.kbps = (int)(bytes * 8 / (a - since)); s_state.encode_ms = (float)avg; s_state.width = (int)cfg.g_w; s_state.height = (int)cfg.g_h; count = bytes = 0; since = a; }
  }
  if (open) vpx_codec_destroy(&enc); if (im) vpx_img_free(im);
}

/* ---- what view.dll calls ---- */
int online_host(const char *server, int secure) {
  if (s_run) return 1; WSADATA w; WSAStartup(0x202, &w); rtc::InitLogger(rtc::LogLevel::Error); if (!s_wake) { s_wake = CreateEventA(nullptr, FALSE, FALSE, nullptr); s_stop = CreateEventA(nullptr, TRUE, FALSE, nullptr); } ResetEvent(s_stop);
  { Lock l(s_m); s_state = OnlineState{}; s_state.state = ONLINE_CONNECTING; s_have = 0; s_out.clear(); } s_busy = false; s_run = 1; s_sig = std::thread(signalling, string(server), secure != 0); s_enc = std::thread(encoding); return 1;
}
void online_stop(void) {
  if (!s_run) return; if (auto g = guest()) { to_server("left " + g->id); Sleep(50); } s_run = 0; SetEvent(s_stop); SetEvent(s_wake); s_cv.notify_all(); if (s_sig.joinable()) s_sig.join(); if (s_enc.joinable()) s_enc.join();
  std::shared_ptr<Guest> g; std::vector<std::shared_ptr<Guest>> old; { Lock l(s_m); g.swap(s_guest); old.swap(s_old); s_state = OnlineState{}; } if (g) old.push_back(g); for (auto &x : old) try { x->pc->close(); } catch (...) {}
}
void online_state(OnlineState *o) { Lock l(s_m); *o = s_state; }
int online_wants(void) { if (!s_run || s_busy) return 0; auto g = guest(); return g && g->up; }
void online_frame(const uint8_t *px, uint32_t w, uint32_t h, float aspect, float zoom) {
  if (!s_run || !w || !h) return; { auto g = guest(); if (!g || !g->up) return; }
  { Lock l(s_m); if (s_have == 2) { std::swap(s_next[0], s_next[1]); s_have = 1; } Pic &n = s_next[s_have]; n.px.assign(px, px + (size_t)w * h * 4); n.w = w; n.h = h; n.aspect = aspect; n.zoom = zoom; n.at = now_ms(); s_busy = ++s_have == 2; } s_cv.notify_one();
}
void online_audio(const int16_t *lr, uint32_t frames, uint32_t rate) {
  auto g = guest(); if (!s_run || !g || !g->up || !g->audio || !g->audio->isOpen() || !rate) return;
  static OpusEncoder *enc; static std::vector<float> in, pcm; static double pos; static uint32_t was, ts; static double clock; static std::shared_ptr<Guest> last;
  if (!enc) { int e; enc = opus_encoder_create(48000, 2, OPUS_APPLICATION_RESTRICTED_LOWDELAY, &e); if (!enc) return; opus_encoder_ctl(enc, OPUS_SET_BITRATE(128000)); opus_encoder_ctl(enc, OPUS_SET_COMPLEXITY(5)); }
  if (g != last || rate != was) { last = g; was = rate; in.assign(8, 0); pcm.clear(); pos = 0; clock = 0; }
  for (uint32_t i = 0; i < frames * 2; i++) in.push_back(lr[i] / 32768.0f);
  const double step = rate / 48000.0; const size_t n = in.size() / 2;                                         /* to 48 kHz through a cubic curve */
  for (; (size_t)pos + 3 < n; pos += step) { const size_t i = (size_t)pos; const float t = (float)(pos - (double)i); for (int c = 0; c < 2; c++) { const float *q = &in[2 * i + c], a = q[0], b = q[2], d = q[4], e = q[6]; pcm.push_back(b + 0.5f * t * (d - a + t * (2 * a - 5 * b + 4 * d - e + t * (3 * (b - d) + e - a)))); } }
  const size_t used = std::min((size_t)pos, n); in.erase(in.begin(), in.begin() + (ptrdiff_t)(used * 2)); pos -= (double)used; size_t p = 0; uint8_t pkt[1500];
  for (; p + 960 <= pcm.size(); p += 960) {
    const double t = now_ms(); if (!clock || std::fabs(t - clock) > 150) { if (clock) ts += (uint32_t)std::max(0.0, (t - clock) * 48); clock = t; }           /* the game stood still for a while */
    const int len = opus_encode_float(enc, &pcm[p], 480, pkt, sizeof pkt); if (len > 0) try { g->audio->sendFrame((const std::byte *)pkt, (size_t)len, rtc::FrameInfo(ts)); } catch (...) {} ts += 480; clock += 10;
  }
  pcm.erase(pcm.begin(), pcm.begin() + (ptrdiff_t)p);
}
int online_pad(uint32_t p[7]) {
  auto g = guest(); if (!s_run || !g || !g->up) return 0; Lock l(s_m); if (now_ms() - s_pad_at < 1500) std::memcpy(p, s_pad, sizeof s_pad); else { p[0] = p[5] = p[6] = 0; p[1] = p[2] = p[3] = p[4] = 128; } return 1;
}
void online_paused(int on) { s_paused = on != 0; }
