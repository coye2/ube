/* GameCube hardware registers: port of src/hw.js (compared against it by test/native-hw.mjs). Transfers complete
 * at once; the PI interrupt cause is derived from each device's own status and mask bits. */
#include "runtime.h"
#include <stdlib.h>
HW hw;
#define R(a) hw.regs[((a) & 0x7fff) >> 2]
#define ARAM_SIZE 0x1000000u

static void ram_write(uint32_t a, const uint8_t *src, uint32_t n) { a &= RAM_MASK; if (n > RAM_MASK + 1u - a) n = RAM_MASK + 1u - a; if (src) memcpy(ppc_mem + a, src, n); else memset(ppc_mem + a, 0, n); }

static void on_bp(void *u, uint32_t reg, uint32_t v) {
  (void)u;
  if (reg == 0x45) { hw.pe_isr |= 8; hw.gx.stats.draw_done++; }                                     /* draw done -> finish interrupt */
  else if (reg == 0x47) { hw.pe_token = v & 0xffff; hw.pe_isr |= 4; hw.gx.stats.tokens++; }
  else if (reg == 0x48) hw.pe_token = v & 0xffff;
}
int hw_language;
void hw_init(Disc *disc) {
  free(hw.aram); free(hw.gx.q); memset(&hw, 0, sizeof hw);
  for (int k = 0; k < 4; k++) hw.pad[k].sx = hw.pad[k].sy = hw.pad[k].cx = hw.pad[k].cy = 128;
  hw.pad[0].on = 1;
  hw.disc = disc; hw.aram = calloc(1, ARAM_SIZE); hw.gx.on_bp = on_bp; hw.gx.need = 1; hw.dsp.need = -1;
  for (int k = 0; k < 3; k++) hw.exi[k].dev = -1;
  /* SRAM with valid checksums: English, stereo, no offsets */
  uint8_t *s = hw.sram; s[0x12] = (uint8_t)hw_language; s[0x13] = 0x2c;   /* language: 0 English, 1 German, 2 French, 3 Spanish, 4 Italian, 5 Dutch */
  uint32_t sum = 0, inv = 0;
  for (int i = 0x0c; i < 0x14; i += 2) { uint32_t w = s[i] << 8 | s[i + 1]; sum += w; inv += ~w & 0xffff; }
  s[0x3a] = s[0x3b] = 0xff;                                                                        /* checksum of the memory cards' (all-zero) flash IDs */
  s[0] = (uint8_t)(sum >> 8); s[1] = (uint8_t)sum; s[2] = (uint8_t)(inv >> 8); s[3] = (uint8_t)inv;
}

/* ---- DSP: ROM boot task, then the JAudio ucode's command protocol ---- */
static void dsp_next(void) {
  if (hw.dsp.head == hw.dsp.tail) return;
  const unsigned k = hw.dsp.head++ & 255;
  hw.dsp_mail = hw.dsp.q[k].mail; hw.dsp_full = 1;
  if (hw.dsp.q[k].irq) R(0x5008) |= 0x80;
}
static void dsp_send(uint32_t mail, int irq) { const unsigned k = hw.dsp.tail++ & 255; hw.dsp.q[k].mail = mail; hw.dsp.q[k].irq = irq; if (!hw.dsp_full) dsp_next(); }
void hw_dsp_mail(uint32_t mail, int irq) { dsp_send(mail, irq); }
static void dsp_reply(uint32_t mail) { dsp_send(0xdcd10004, 1); dsp_send(mail, 0); }
/* Games other than Wind Waker: the sound program is told apart by its checksum in the report. Nintendo's standard one (AX) is
 * mixed by ax_ucode.c; its answers are "started", and "list done" for every command list. */
struct SoundInfo sound_info = { 1 };
static void ucode_started(uint32_t at, uint32_t len) {
  uint32_t crc = ~0u; for (uint32_t k = 0; k < len && k < 0x4000; k++) { crc ^= ppc_mem[(at + k) & RAM_MASK]; for (int b = 0; b < 8; b++) crc = crc >> 1 ^ (crc & 1 ? 0xedb88320u : 0); }
  const uint32_t k = sound_info.boots++ & 7; sound_info.crc[k] = ~crc; sound_info.len[k] = len; hw.dsp.ax = 0; ax_reset(); dsp_send(0xdcd10000, 1);
}
static void ax_mail(uint32_t m) {
  if (hw.dsp.setup) { if (hw.dsp.setup == 1) hw.dsp.up[0] = m; else if (hw.dsp.setup == 2) hw.dsp.up[1] = m; if (hw.dsp.setup++ == 10) { hw.dsp.setup = 0; ucode_started(hw.dsp.up[0], hw.dsp.up[1]); } return; }   /* a task switch: ten words describe the next program */
  if (hw.dsp.ax) { hw.dsp.ax = 0; sound_info.lists++; if (hw.snd) ax_list(m, hw.dsp.ax_words); dsp_send(0xdcd10002, 1); return; }                 /* the list's address */
  if (m >> 16 == 0xbabe) { hw.dsp.ax = 1; hw.dsp.ax_words = m & 0xffff; }
  else if (m == 0xcdd10000) dsp_send(0xdcd10001, 1);
  else if (m == 0xcdd10001) hw.dsp.setup = 1;
  else if (m == 0xcdd10002) { hw.dsp.running = 0; hw.dsp.prev = 0; hw.dsp.up[0] = hw.dsp.up[1] = 0; dsp_send(0x8071feed, 0); }
  else if (m != 0xcdd10003) sound_info.other[sound_info.nother++ & 7] = m;
}
static void dsp_recv(uint32_t m) {
  if (!sound_info.zelda) {
    if (hw.dsp.running) { ax_mail(m); return; }
    if (hw.dsp.prev >> 16 == 0x80f3) {                                                                  /* the boot program: pairs of (what, value) */
      const uint32_t what = hw.dsp.prev; hw.dsp.prev = 0; if (what == 0x80f3a001) hw.dsp.up[0] = m; else if (what == 0x80f3a002) hw.dsp.up[1] = m;
      else if (what == 0x80f3d001) { hw.dsp.running = 1; ucode_started(hw.dsp.up[0], hw.dsp.up[1]); }
    } else hw.dsp.prev = m;
    return;
  }
  if (!hw.dsp.running) {
    if (hw.dsp.prev == 0x80f3d001) { hw.dsp.running = 1; hw.dsp.need = -1; dsp_send(0xdcd10000, 1); dsp_send(0xf3551111, 0); if (hw.snd) zelda_reset(); }
    hw.dsp.prev = m; return;
  }
  if (hw.snd) { zelda_mail(m); return; }
  if (hw.dsp.need < 0) { if (m >= 0x100) return; hw.dsp.need = m ? m : 1; hw.dsp.got = 0; return; }   /* word count, then the words */
  if (hw.dsp.got++ == 0) hw.dsp.cmd0 = m;
  if (hw.dsp.got < hw.dsp.need) return;
  hw.dsp.need = -1;
  if (hw.dsp.cmd0 >> 24 == 0x82) hw.dsp.frames++;                                                  /* DsyncFrame: answered on the next retrace */
  else dsp_reply(0xf3550000 | hw.dsp.cmd0 >> 16);
}
static void dsp_cr(uint32_t old) {
  const uint32_t cr = R(0x5008) & 0xffff, prev = old & 0xffff;
  uint32_t n = (cr & ~0xa8u) | (prev & 0xa8 & ~cr);                                                 /* AID/AR/DSP interrupt bits: write 1 to clear */
  if (cr & 1) { n &= ~1u; memset(&hw.dsp, 0, sizeof hw.dsp); hw.dsp.need = -1; hw.dsp_mail = 0x8071feed; hw.dsp_full = 1; }
  if ((prev & 4) && !(cr & 4) && !hw.dsp.running) { hw.dsp_mail = 0x8071feed; hw.dsp_full = 1; }
  R(0x5008) = (R(0x5008) & 0xffff0000) | (n & ~0x200u);
}
static void aram_dma(uint32_t count) {
  const uint32_t mm = R(0x5020) & 0x03ffffe0, ar = R(0x5024) & 0x03ffffe0, n = count & 0x7fffffff;
  uint32_t in = ar < ARAM_SIZE ? (n < ARAM_SIZE - ar ? n : ARAM_SIZE - ar) : 0;                      /* no expansion: past 16 MiB reads zero, drops writes */
  if (n) {
    if (count >> 31) { if (in) ram_write(mm, hw.aram + ar, in); if (n > in && mm + in <= RAM_MASK) ram_write(mm + in, NULL, n - in); }
    else if (in) { const uint32_t a = mm & RAM_MASK, room = RAM_MASK + 1u - a; memcpy(hw.aram + ar, ppc_mem + a, in < room ? in : room); }
  }
  R(0x5028) = 0; R(0x5008) |= 0x20;
}

/* ---- EXI: only the IPL chip (clock, settings memory, debug UART) is attached ---- */
static uint8_t ipl_byte(int c, uint8_t in) {
  if (hw.exi[c].cursor < 4) { hw.exi[c].cmd = hw.exi[c].cmd << 8 | in; hw.exi[c].cursor++; return 0; }
  const uint32_t cmd = hw.exi[c].cmd, wr = cmd >> 31, addr = (cmd >> 6) & 0x1ffffff, off = hw.exi[c].cursor++ - 4;
  if (addr == 0x800000) return wr ? 0 : (uint8_t)((hw.rtc + (uint32_t)(hw.now / 1000)) >> (24 - 8 * (off & 3)));
  if (addr >= 0x800004 && addr < 0x800014) { const uint32_t i = ((addr - 0x800004) * 4 + off) & 63; if (wr) { hw.sram[i] = in; return 0; } return hw.sram[i]; }
  if (addr == 0x800400 && wr && in && hw.on_console) hw.on_console((char)in);
  return 0;
}
static uint8_t exi_byte(int c, uint8_t in) { return c == 0 && hw.exi[0].dev == 1 ? ipl_byte(0, in) : c == 0 && hw.exi[0].dev == 0 && card_present() ? card_byte(in) : 0; }
static void exi_write(uint32_t r, uint32_t nw, uint32_t old) {
  const int c = (int)((r - 0x6800) / 0x14); const uint32_t base = 0x6800 + c * 0x14, reg = r - base;
  if (reg == 0) {
    const int cs = (nw >> 7) & 7, dev = cs & 1 ? 0 : cs & 2 ? 1 : cs & 4 ? 2 : -1;
    if (c == 0 && dev != hw.exi[0].dev && card_present()) { if (hw.exi[0].dev == 0) card_select(0); if (dev == 0) card_select(1); }
    if (dev != hw.exi[c].dev) { hw.exi[c].dev = dev; hw.exi[c].cursor = hw.exi[c].cmd = 0; }
    R(r) = (nw & ~0x180au) | (old & 0x80a & ~nw);
  } else if (reg == 0xc && (nw & 1)) {
    const uint32_t rw = (nw >> 2) & 3, len = ((nw >> 4) & 3) + 1;
    if (nw & 2) {
      const uint32_t mar = R(base + 4) & 0x03ffffe0, n = R(base + 8);
      for (uint32_t k = 0; k < n && k <= RAM_MASK; k++) { uint8_t *p = ppc_mem + ((mar + k) & RAM_MASK); if (rw == 0) *p = exi_byte(c, 0); else if (rw == 1) exi_byte(c, *p); }
    } else {
      const uint32_t data = R(base + 0x10); uint32_t d = 0;
      for (uint32_t k = 0; k < len; k++) d |= (uint32_t)exi_byte(c, rw ? (uint8_t)(data >> (24 - 8 * k)) : 0) << (24 - 8 * k);
      if (rw != 1) R(base + 0x10) = d;
    }
    R(r) = nw & ~1u; R(base) |= 8;                                                                  /* transfer done, TCINT */
  }
}
static void di_write(uint32_t cr) {
  if (!(cr & 1)) return;
  const uint32_t cmd = R(0x6008), op = cmd >> 24, mar = R(0x6014) & 0x03ffffe0, len = R(0x6010); const uint64_t off = (uint64_t)R(0x600c) * 4;
  if (op == 0xa8) {
    const uint32_t a = mar & RAM_MASK, room = RAM_MASK + 1u - a, n = len < room ? len : room;
    if (hw.disc) disc_read(hw.disc, off, n, ppc_mem + a); else ram_write(a, NULL, n);
    hw.di_reads++; hw.di_bytes += len; R(0x6018) = 0;
  } else if (op == 0x12) { ram_write(mar, NULL, 32); R(0x6018) = 0; }
  else if (op == 0xe0) R(0x6020) = 0;
  if (hw.on_di) hw.on_di(cmd, off, len, mar);
  R(0x601c) = cr & ~1u; R(0x6000) |= 0x10;
}

/* ---- AI sample counter ---- */
static uint32_t ai_count(void) { return (uint32_t)(int64_t)(hw.ai.playing ? hw.ai.base + floor((hw.now - hw.ai.start) * ((R(0x6c00) & 2) ? 48000 : 32000) / 1000) : hw.ai.base); }
static void ai_cr(uint32_t nw, uint32_t old) {
  const double cur = ai_count(); uint32_t v = (nw & ~8u) | (old & 8 & ~nw);
  if (nw & 0x20) { hw.ai.base = 0; hw.ai.fired = 0; v &= ~0x20u; } else hw.ai.base = cur;
  hw.ai.start = hw.now; hw.ai.playing = v & 1; R(0x6c00) = v;
}

/* ---- SI: a standard controller in every port that is switched on (port 1 always is) ---- */
static void si_rdst(void) { R(0x6434) = (R(0x6434) & ~0x20000000u) | ((R(0x6438) & 0x20202020) ? 0x20000000 : 0); }
static void si_poll(uint32_t ch, uint32_t w[2]) {
  w[0] = ((hw.pad[ch].b & 0x1f7f) | 0x80) << 16 | hw.pad[ch].sx << 8 | hw.pad[ch].sy; w[1] = hw.pad[ch].cx << 24 | hw.pad[ch].cy << 16 | hw.pad[ch].l << 8 | hw.pad[ch].r;
}
static void si_com(uint32_t nw, uint32_t old) {
  uint32_t v = (nw & ~0x80000000u) | (old & 0x80000000 & ~nw);
  if (nw & 1) {
    const uint32_t ch = nw >> 1 & 3, in = (nw >> 8 & 0x7f) ? nw >> 8 & 0x7f : 128, cmd = R(0x6480) >> 24; uint32_t w[3] = { 0 }; int ok = hw.pad[ch].on;
    if (cmd == 0x00 || cmd == 0xff) w[0] = 0x09000000;                      /* ID: standard controller */
    else if (cmd == 0x41 || cmd == 0x42) { w[0] = 0x00808080; w[1] = 0x80800000; }   /* origin */
    else if (cmd == 0x40) { si_poll(ch, w); if (ok) hw.pad[ch].motor = (R(0x6480) >> 8 & 3) == 1; } else ok = 0;
    if (ok) { for (uint32_t k = 0; k < in; k += 4) R(0x6480 + k) = k < 12 ? w[k / 4] : 0; v &= ~0x08000000u; }
    else { v |= 0x08000000; R(0x6438) |= 0x08000000 >> (8 * ch); }          /* nobody answered */
    v = (v & ~1u) | 0x80000000;
  }
  R(0x6434) = v; si_rdst();
}
static void si_vblank(void) {
  const uint32_t poll = R(0x6430); if (!(poll & 0x80)) return;
  for (uint32_t ch = 0; ch < 4; ch++) {
    if (!(poll & (0x80u >> ch))) continue;
    if (!hw.pad[ch].on) { hw.pad[ch].motor = 0; R(0x6438) |= 0x08000000 >> (8 * ch); continue; }
    uint32_t w[2]; const uint32_t r = 0x6400 + 12 * ch; hw.pad[ch].motor = (R(r) & 3) == 1;                 /* the poll command 0x4003xx: 1 = rumble */
    si_poll(ch, w); R(r + 4) = w[0]; R(r + 8) = w[1]; R(0x6438) |= 0x20000000 >> (8 * ch);
  }
  si_rdst();
}

static uint32_t cause(void) {
  uint32_t c = 0;
  for (int k = 0; k < 4; k++) { const uint32_t d = R(0x2030 + 4 * k); if ((d & 0x90000000) == 0x90000000) c |= INT_VI; }
  const uint32_t di = R(0x6000); if ((di & 0x18) == 0x18 || (di & 6) == 6 || (di & 0x60) == 0x60) c |= INT_DI;
  for (int k = 0; k < 3; k++) { const uint32_t s = R(0x6800 + 0x14 * k); if ((s & 3) == 3 || (s & 0xc) == 0xc || (s & 0xc00) == 0xc00) c |= INT_EXI; }
  if ((R(0x6434) & 0xc0000000) == 0xc0000000 || (R(0x6434) & 0x30000000) == 0x30000000) c |= INT_SI;
  if ((R(0x6c00) & 0xc) == 0xc) c |= INT_AI;
  if ((hw.pe_isr & 5) == 5) c |= INT_PE_TOKEN;
  if ((hw.pe_isr & 10) == 10) c |= INT_PE_FINISH;
  const uint32_t d = R(0x5008); if ((d & 0x180) == 0x180 || (d & 0x60) == 0x60 || (d & 0x18) == 0x18) c |= INT_DSP;
  return c;
}
/* ---- AI DMA: plays 32-byte blocks of 8 stereo samples; the interrupt comes when a buffer starts, so the game can set the next one ---- */
static uint32_t dma_rate(void) { return R(0x6c00) & 0x40 ? 32000 : 48000; }
static void dma_start(double t) {
  hw.dma.at = R(0x5030) & 0x01ffffe0; hw.dma.blocks = R(0x5034) & 0x7fff; hw.dma.end = t + hw.dma.blocks * 8000.0 / dma_rate(); hw.dma.buffers++;
  if (hw.on_audio && hw.dma.blocks && hw.dma.at + hw.dma.blocks * 32 <= RAM_MASK + 1u) hw.on_audio(ppc_mem + hw.dma.at, hw.dma.blocks * 8, dma_rate());
  R(0x5008) |= 8;
}
double hw_next(void) { double t = hw.next_vi; if (hw.dma.on && hw.dma.end < t) t = hw.dma.end; return t; }
uint32_t hw_pending(void) { return cause() & R(0x3004); }

uint32_t hw_read(uint32_t a, int size) {
  const uint32_t o = a - 0xcc000000u, r = o & ~3u;
  if (o >= 0x8000) return 0;
  if (r == 0x6404 || r == 0x6410 || r == 0x641c || r == 0x6428) { R(0x6438) &= ~(0x20000000u >> 8 * ((r - 0x6404) / 12)); si_rdst(); }   /* reading a port's input clears its ready bit */
  uint32_t w = R(r);
  switch (r) {
    case 0x1008: w = (w & 0xffff0000) | (hw.pe_isr & 0xffff); break;
    case 0x100c: w = (w & 0xffff0000) | hw.pe_token; break;
    case 0x0000: w = (w & 0xffff) | 0x000c0000; break;                                              /* CP idle */
    case 0x6c08: w = ai_count(); break;
    case 0x202c: hw.vi_line = (hw.vi_line + 1) % 525; w = hw.vi_line << 16 | hw.vi_line; break;
    case 0x302c: w = 0x245010b1; break;                                                             /* console revision */
    case 0x3000: w = cause(); break;
    case 0x5014: w |= 1; break;                                                                     /* ARAM ready */
    case 0x5004: w = hw.dsp_full ? hw.dsp_mail : 0; break;
    case 0x5000: w = 0; break;
    case 0x5038: if (hw.dma.on) { const double left = (hw.dma.end - hw.now) * dma_rate() / 8000; w = (w & 0xffff0000) | (left > 0 ? (uint32_t)left : 0); } break;
    case 0x6800: if (card_present()) w |= 0x1000; break;                                            /* something is plugged into slot A */
    default: break;
  }
  if (r == 0x5004 && (size == 4 || (size == 2 && (a & 2)))) { hw.dsp_full = 0; dsp_next(); }            /* the low half pops the mail */
  return size == 4 ? w : size == 2 ? (w >> ((2 - (a & 2)) * 8)) & 0xffff : (w >> ((3 - (a & 3)) * 8)) & 0xff;
}
void hw_write(uint32_t a, int size, uint32_t v) {
  const uint32_t o = a - 0xcc000000u, r = o & ~3u;
  if (o >= 0x8000) { if (o < 0x9000) { hw.fifo_bytes += size; gx_push(&hw.gx, size, v); } return; }
  const uint32_t old = R(r); uint32_t nw = v;
  if (size != 4) { const int sh = size == 2 ? (2 - (a & 2)) * 8 : (3 - (a & 3)) * 8; const uint32_t m = (size == 2 ? 0xffffu : 0xffu) << sh; nw = (old & ~m) | (v << sh & m); }
  const int low = size == 4 || (a & 2);
  if (r == 0x3000) nw = 0;
  if (r == 0x5000 && low) dsp_recv(size == 4 ? nw : (old & 0xffff0000) | (v & 0xffff));
  R(r) = nw; if (r == 0x201c && nw != old) { hw.vi_flips++; hw.vi_flip_at = hw.now; }
  if (r == 0x6c00) ai_cr(nw, old);
  else if (r == 0x1008) { if (low) hw.pe_isr = (nw & 3) | (hw.pe_isr & 0xc & ~nw); }
  else if (r >= 0x6800 && r < 0x683c) exi_write(r, nw, old);
  else if (r == 0x601c) di_write(nw);
  else if (r == 0x6000) R(r) = (old & ~(nw & 0x54)) | (nw & 0x2a);
  else if (r == 0x5008) dsp_cr(old);
  else if (r == 0x5034 && low && hw.snd) { const int on = nw >> 15 & 1; if (on && !hw.dma.on) dma_start(hw.now); hw.dma.on = on; }
  else if (r == 0x5028 && low) aram_dma(nw);
  else if (r == 0x6434) si_com(nw, old);
  else if (r == 0x6438) R(r) = old & ~(nw & 0x0f0f0f0f);
}
void hw_update(void) {
  const double now = hw.now, f = hw.pal && ((R(0x2000) >> 8) & 3) == 1 ? 1000.0 / 50 : 1000.0 / 60;   /* VI DCR format 1 = PAL 50 Hz */
  if (card_present() && card_irq()) R(0x6800) |= 2;
  if (hw.dma.on && now >= hw.dma.end && !(R(0x5008) & 8)) dma_start(now > hw.dma.end + 100 ? now : hw.dma.end);
  if (!hw.vi_on) { hw.vi_on = 1; hw.next_vi = now; }
  if (now < hw.next_vi) return;
  hw.next_vi += f; if (now > hw.next_vi + 100) hw.next_vi = now + f;
  hw.retraces++; hw.gx.now = now;
  if (!hw.snd && hw.dsp.frames > 0) { hw.dsp.frames--; dsp_reply(0xf355ff00); }
  const uint32_t cr = R(0x6c00);
  if ((cr & 0x10) && hw.ai.playing) { const uint32_t n = ai_count(), it = R(0x6c0c); if (n >= it && !hw.ai.fired) { hw.ai.fired = 1; R(0x6c00) = cr | 8; } else if (n < it) hw.ai.fired = 0; }
  for (int k = 0; k < 4; k++) if (R(0x2030 + 4 * k) & 0x10000000) R(0x2030 + 4 * k) |= 0x80000000;
  si_vblank();
  if (hw.on_retrace) hw.on_retrace();
}
