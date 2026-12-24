/* H.264 with what the PC has: packed by an NVIDIA graphics card (NVENC, nvEncodeAPI64.dll comes with its driver), unpacked by Windows itself (Media Foundation).
 * Everything is looked up while running; when a part is missing, online.cpp goes on with VP8. */
#pragma once
#include <d3d11.h>
#include <dxgi.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mftransform.h>
#include "h264_test.h"
#include "third_party/nvEncodeAPI.h"
struct Nvenc {
  NV_ENCODE_API_FUNCTION_LIST f{}; void *s = nullptr; ID3D11Device *dev = nullptr; NV_ENC_INPUT_PTR in = nullptr, in2 = nullptr; NV_ENC_OUTPUT_PTR out = nullptr; NV_ENC_CONFIG cfg{}; NV_ENC_INITIALIZE_PARAMS ini{}; uint32_t w = 0, h = 0; char why[160] = ""; 
  bool fail(const char *at, int e) { std::snprintf(why, sizeof why, "%s (%d)", at, e); close(); return false; }
  bool device() {
    IDXGIFactory1 *fa = nullptr; using Make = HRESULT(WINAPI *)(REFIID, void **); HMODULE dx = LoadLibraryA("dxgi.dll"), d11 = LoadLibraryA("d3d11.dll"); if (!dx || !d11) return false;
    const auto make = (Make)(void *)GetProcAddress(dx, "CreateDXGIFactory1"); const auto cd = (PFN_D3D11_CREATE_DEVICE)(void *)GetProcAddress(d11, "D3D11CreateDevice"); if (!make || !cd || FAILED(make(__uuidof(IDXGIFactory1), (void **)&fa))) return false;
    IDXGIAdapter1 *a = nullptr; for (UINT k = 0; !dev && fa->EnumAdapters1(k, &a) == S_OK; k++) { DXGI_ADAPTER_DESC1 d; if (SUCCEEDED(a->GetDesc1(&d)) && d.VendorId == 0x10de) cd(a, D3D_DRIVER_TYPE_UNKNOWN, nullptr, 0, nullptr, 0, D3D11_SDK_VERSION, &dev, nullptr, nullptr); a->Release(); }
    fa->Release(); if (IDXGIDevice *g = nullptr; dev && SUCCEEDED(dev->QueryInterface(__uuidof(IDXGIDevice), (void **)&g))) { g->SetGPUThreadPriority(7); g->Release(); }       /* its small copies go before the game's next picture */
    return dev != nullptr;
  }
  void rate(uint32_t kbps, uint32_t fps) {
    auto &r = cfg.rcParams; r.rateControlMode = NV_ENC_PARAMS_RC_CBR; r.averageBitRate = r.maxBitRate = kbps * 1000; r.vbvBufferSize = (uint32_t)((uint64_t)kbps * 1000 * 2 / fps); r.vbvInitialDelay = r.vbvBufferSize; ini.frameRateNum = fps; ini.frameRateDen = 1;
  }
  bool open(uint32_t W, uint32_t H, uint32_t kbps, uint32_t fps, int profile) {
    close(); why[0] = 0; HMODULE m = LoadLibraryA("nvEncodeAPI64.dll"); if (!m) return fail("no NVIDIA encoder", 0); uint32_t v = 0; using Ver = NVENCSTATUS(NVENCAPI *)(uint32_t *); using Inst = NVENCSTATUS(NVENCAPI *)(NV_ENCODE_API_FUNCTION_LIST *);
    const auto ver = (Ver)(void *)GetProcAddress(m, "NvEncodeAPIGetMaxSupportedVersion"); const auto inst = (Inst)(void *)GetProcAddress(m, "NvEncodeAPICreateInstance"); if (!ver || !inst || ver(&v) || v < (NVENCAPI_MAJOR_VERSION << 4 | NVENCAPI_MINOR_VERSION)) return fail("the NVIDIA driver is too old", (int)v);
    f = {}; f.version = NV_ENCODE_API_FUNCTION_LIST_VER; if (const int e = inst(&f)) return fail("create", e); if (!device()) return fail("no NVIDIA device", 0);
    NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS o{}; o.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER; o.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX; o.device = dev; o.apiVersion = NVENCAPI_VERSION; if (const int e = f.nvEncOpenEncodeSessionEx(&o, &s)) return fail("session", e);
    NV_ENC_PRESET_CONFIG p{}; p.version = NV_ENC_PRESET_CONFIG_VER; p.presetCfg.version = NV_ENC_CONFIG_VER; const GUID preset = NV_ENC_PRESET_P3_GUID; if (const int e = f.nvEncGetEncodePresetConfigEx(s, NV_ENC_CODEC_H264_GUID, preset, NV_ENC_TUNING_INFO_LOW_LATENCY, &p)) return fail("preset", e);
    cfg = p.presetCfg; cfg.version = NV_ENC_CONFIG_VER; cfg.profileGUID = profile >= 100 ? NV_ENC_H264_PROFILE_HIGH_GUID : profile == 77 ? NV_ENC_H264_PROFILE_MAIN_GUID : NV_ENC_H264_PROFILE_BASELINE_GUID; cfg.gopLength = NVENC_INFINITE_GOPLENGTH; cfg.frameIntervalP = 1;
    cfg.rcParams.multiPass = NV_ENC_MULTI_PASS_DISABLED; cfg.rcParams.enableAQ = 0;            /* everything that would also need the card's 3D side is off: the game has that to itself */ cfg.rcParams.zeroReorderDelay = 1; cfg.rcParams.enableLookahead = 0;
    auto &q = cfg.encodeCodecConfig.h264Config; q.idrPeriod = NVENC_INFINITE_GOPLENGTH; q.repeatSPSPPS = 1; q.outputAUD = 0; q.level = NV_ENC_LEVEL_AUTOSELECT; q.chromaFormatIDC = 1; if (profile < 77) { q.entropyCodingMode = NV_ENC_H264_ENTROPY_CODING_MODE_CAVLC; q.adaptiveTransformMode = NV_ENC_H264_ADAPTIVE_TRANSFORM_DISABLE; }
    auto &u = q.h264VUIParameters; u.videoSignalTypePresentFlag = 1; u.videoFormat = NV_ENC_VUI_VIDEO_FORMAT_UNSPECIFIED; u.videoFullRangeFlag = 0; u.colourDescriptionPresentFlag = 1; u.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709; u.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709; u.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;
    u.bitstreamRestrictionFlag = 1;                                        /* tells the other side that no picture has to wait for a later one */
    ini = {}; ini.version = NV_ENC_INITIALIZE_PARAMS_VER; ini.encodeGUID = NV_ENC_CODEC_H264_GUID; ini.presetGUID = preset; ini.tuningInfo = NV_ENC_TUNING_INFO_LOW_LATENCY; ini.encodeWidth = ini.darWidth = ini.maxEncodeWidth = w = W; ini.encodeHeight = ini.darHeight = ini.maxEncodeHeight = h = H; ini.enablePTD = 1; ini.encodeConfig = &cfg; rate(kbps, fps);
    if (const int e = f.nvEncInitializeEncoder(s, &ini)) return fail("start", e);
    NV_ENC_CREATE_INPUT_BUFFER ib{}; ib.version = NV_ENC_CREATE_INPUT_BUFFER_VER; ib.width = W; ib.height = H; ib.bufferFmt = NV_ENC_BUFFER_FORMAT_IYUV; if (const int e = f.nvEncCreateInputBuffer(s, &ib)) return fail("input", e); in = ib.inputBuffer; ib.bufferFmt = NV_ENC_BUFFER_FORMAT_NV12; ib.inputBuffer = nullptr; if (const int e = f.nvEncCreateInputBuffer(s, &ib)) return fail("input", e); in2 = ib.inputBuffer;
    NV_ENC_CREATE_BITSTREAM_BUFFER bb{}; bb.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER; if (const int e = f.nvEncCreateBitstreamBuffer(s, &bb)) return fail("output", e); out = bb.bitstreamBuffer; return true;
  }
  bool change(uint32_t kbps, uint32_t fps) { rate(kbps, fps); NV_ENC_RECONFIGURE_PARAMS r{}; r.version = NV_ENC_RECONFIGURE_PARAMS_VER; r.reInitEncodeParams = ini; return f.nvEncReconfigureEncoder(s, &r) == 0; }
  bool pack(const vpx_image_t *im, const uint8_t *nv12, bool key, std::vector<uint8_t> &o) {            /* im: I420, or nv12 */
    const NV_ENC_INPUT_PTR in = nv12 ? in2 : this->in; NV_ENC_LOCK_INPUT_BUFFER l{}; l.version = NV_ENC_LOCK_INPUT_BUFFER_VER; l.inputBuffer = in; if (const int e = f.nvEncLockInputBuffer(s, &l)) return fail("lock", e); uint8_t *d = (uint8_t *)l.bufferDataPtr; const uint32_t pitch = l.pitch;
    if (nv12) for (uint32_t y = 0; y < h * 3 / 2; y++) std::memcpy(d + (size_t)y * pitch, nv12 + (size_t)y * w, w); else {
    for (uint32_t y = 0; y < h; y++) std::memcpy(d + (size_t)y * pitch, im->planes[0] + (size_t)y * im->stride[0], w); d += (size_t)pitch * h;
    for (int k = 1; k < 3; k++) { for (uint32_t y = 0; y < h / 2; y++) std::memcpy(d + (size_t)y * (pitch / 2), im->planes[k] + (size_t)y * im->stride[k], w / 2); d += (size_t)(pitch / 2) * (h / 2); } }
    f.nvEncUnlockInputBuffer(s, in); static uint64_t n; NV_ENC_PIC_PARAMS p{}; p.version = NV_ENC_PIC_PARAMS_VER; p.inputWidth = w; p.inputHeight = h; p.inputPitch = pitch; p.inputBuffer = in; p.bufferFmt = nv12 ? NV_ENC_BUFFER_FORMAT_NV12 : NV_ENC_BUFFER_FORMAT_IYUV; p.outputBitstream = out; p.pictureStruct = NV_ENC_PIC_STRUCT_FRAME; p.inputTimeStamp = n++; if (key) p.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
    if (const int e = f.nvEncEncodePicture(s, &p)) return fail("picture", e); NV_ENC_LOCK_BITSTREAM b{}; b.version = NV_ENC_LOCK_BITSTREAM_VER; b.outputBitstream = out; if (const int e = f.nvEncLockBitstream(s, &b)) return fail("result", e);
    o.assign((uint8_t *)b.bitstreamBufferPtr, (uint8_t *)b.bitstreamBufferPtr + b.bitstreamSizeInBytes); f.nvEncUnlockBitstream(s, out); return true;
  }
  void close() { if (s) { if (in) f.nvEncDestroyInputBuffer(s, in); if (in2) f.nvEncDestroyInputBuffer(s, in2); if (out) f.nvEncDestroyBitstreamBuffer(s, out); f.nvEncDestroyEncoder(s); } s = in = in2 = out = nullptr; if (dev) dev->Release(); dev = nullptr; }
  ~Nvenc() { close(); }
};
struct MfDec {                                                             /* used from one thread */
  IMFTransform *t = nullptr; decltype(&MFCreateSample) sample = nullptr; decltype(&MFCreateMemoryBuffer) memory = nullptr; uint32_t w = 0, h = 0, coded = 0, stride = 0; int64_t n = 0; bool com = false; char why[80] = "";
  bool fail(const char *at, HRESULT e) { std::snprintf(why, sizeof why, "%s (%08lx)", at, (unsigned long)e); close(); return false; }
  bool open() {
    close(); why[0] = 0; com = SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED)); HMODULE m = LoadLibraryA("mfplat.dll"); if (!m) return fail("no Media Foundation", 0); const auto start = (decltype(&MFStartup))(void *)GetProcAddress(m, "MFStartup"); const auto type = (decltype(&MFCreateMediaType))(void *)GetProcAddress(m, "MFCreateMediaType");
    sample = (decltype(sample))(void *)GetProcAddress(m, "MFCreateSample"); memory = (decltype(memory))(void *)GetProcAddress(m, "MFCreateMemoryBuffer"); if (!start || !type || !sample || !memory) return fail("old Media Foundation", 0); HRESULT e; if (FAILED(e = start(MF_VERSION, MFSTARTUP_LITE))) return fail("start", e);
    static const GUID H264 = {0x62CE7E72, 0x4C71, 0x4D20, {0xB1, 0x5D, 0x45, 0x28, 0x31, 0xA8, 0x7D, 0x9D}}, LOW = {0x9C27891A, 0xED7A, 0x40E1, {0x88, 0xE8, 0xB2, 0x27, 0x27, 0xA0, 0x24, 0xEE}};
    if (FAILED(e = CoCreateInstance(H264, nullptr, CLSCTX_INPROC_SERVER, __uuidof(IMFTransform), (void **)&t))) return fail("no H.264 decoder", e); IMFAttributes *a = nullptr; if (SUCCEEDED(t->GetAttributes(&a)) && a) { a->SetUINT32(LOW, 1); a->Release(); }
    IMFMediaType *i = nullptr; type(&i); i->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video); i->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264); e = t->SetInputType(0, i, 0); i->Release(); if (FAILED(e)) return fail("input", e); if (!format()) return fail("output", 0);
    t->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0); t->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0); return true;
  }
  bool format() {
    IMFMediaType *o = nullptr; for (DWORD k = 0; t->GetOutputAvailableType(0, k, &o) == S_OK; k++) {
      GUID g{}; o->GetGUID(MF_MT_SUBTYPE, &g); if (g != MFVideoFormat_NV12) { o->Release(); continue; } const bool ok = SUCCEEDED(t->SetOutputType(0, o, 0)); UINT64 z = 0; o->GetUINT64(MF_MT_FRAME_SIZE, &z); w = (uint32_t)(z >> 32); h = coded = (uint32_t)z; UINT32 st = 0; stride = SUCCEEDED(o->GetUINT32(MF_MT_DEFAULT_STRIDE, &st)) && (int)st > 0 ? st : w;
      MFVideoArea ar{}; UINT32 got = 0; if (SUCCEEDED(o->GetBlob(MF_MT_MINIMUM_DISPLAY_APERTURE, (UINT8 *)&ar, sizeof ar, &got)) && got == sizeof ar && ar.Area.cx > 0 && ar.Area.cy > 0) { w = (uint32_t)ar.Area.cx; h = (uint32_t)ar.Area.cy; } else if (h == 1088) h = 1080; o->Release(); return ok; } return false;
  }
  /* true = decoded or simply nothing yet; got = a picture came out */
  template <class F> bool unpack(const uint8_t *p, size_t len, bool &got, F &&show) {
    got = false; if (!t) return false; IMFMediaBuffer *b = nullptr; IMFSample *s = nullptr; if (FAILED(memory((DWORD)len, &b))) return false; BYTE *d; b->Lock(&d, nullptr, nullptr); std::memcpy(d, p, len); b->Unlock(); b->SetCurrentLength((DWORD)len); sample(&s); s->AddBuffer(b); s->SetSampleTime(n * 166667); s->SetSampleDuration(166667); n++;
    HRESULT e = t->ProcessInput(0, s, 0); if (e == MF_E_NOTACCEPTING) { drain(got, show); e = t->ProcessInput(0, s, 0); } s->Release(); b->Release(); if (FAILED(e)) return false; return drain(got, show);
  }
  template <class F> bool drain(bool &got, F &&show) {
    for (int k = 0; k < 40; k++) {
      MFT_OUTPUT_STREAM_INFO i{}; t->GetOutputStreamInfo(0, &i); MFT_OUTPUT_DATA_BUFFER o{}; IMFMediaBuffer *b = nullptr; const bool own = !(i.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)); if (own) { if (FAILED(memory(std::max<DWORD>(i.cbSize, stride * coded * 3 / 2), &b))) return false; sample(&o.pSample); o.pSample->AddBuffer(b); b->Release(); }
      DWORD st = 0; const HRESULT e = t->ProcessOutput(0, 1, &o, &st); if (o.pEvents) o.pEvents->Release();
      if (e == S_OK && o.pSample) { IMFMediaBuffer *c = nullptr; if (SUCCEEDED(o.pSample->ConvertToContiguousBuffer(&c))) { BYTE *d; DWORD l = 0; if (SUCCEEDED(c->Lock(&d, nullptr, &l))) { if (l >= stride * coded * 3 / 2) { show(d, d + (size_t)stride * coded, stride, w, h); got = true; } c->Unlock(); } c->Release(); } }
      if (o.pSample) o.pSample->Release(); if (e == MF_E_TRANSFORM_STREAM_CHANGE) { if (!format()) return false; continue; } if (e == MF_E_TRANSFORM_NEED_MORE_INPUT) return true; if (FAILED(e)) return false;
    } return true;
  }
  void close() { if (t) t->Release(); t = nullptr; if (com) CoUninitialize(); com = false; }
  ~MfDec() { close(); }
  bool works() {                                                           /* decodes the built-in picture and looks at its colour */
    if (!open()) return false; bool good = false, got = false; for (int k = 0; k < 6 && !good; k++) if (!unpack(H264_TEST, sizeof H264_TEST, got, [&](const uint8_t *y, const uint8_t *uv, uint32_t st, uint32_t W, uint32_t H) { const int Y = y[st * 80 + 100], U = uv[st * 40 + 100], V = uv[st * 40 + 101]; std::snprintf(why, sizeof why, "colour %d %d %d, %u x %u", Y, U, V, W, H); good = W == 320 && H == 176 && std::abs(Y - 88) < 14 && U < 115 && V > 165; })) return fail("test picture", 0);
    if (!good && !why[0]) std::snprintf(why, sizeof why, "no picture came out"); return good;
  }
};
