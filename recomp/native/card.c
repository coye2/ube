/* Memory card in slot A: a 251-block card (16 Mbit) kept in a raw image file, the format Dolphin uses too. The card answers the EXI
 * commands the SDK's CARD library sends; a new file is created already formatted (as CARDFormat does), so the game asks nothing. */
#include "runtime.h"
#include <stdlib.h>
#include <string.h>
#define SIZE 0x200000u
#define SECTOR 0x2000u
enum { READY = 1, BUSY = 0x80, UNLOCKED = 0x40 };
static struct { FILE *f; uint8_t *d; uint8_t cmd, status, irq_on, buf[128]; uint32_t pos, addr; double done_at; int pending; } k;
CardStats card_stats;

static void put16(uint8_t *p, uint32_t v) { p[0] = (uint8_t)(v >> 8); p[1] = (uint8_t)v; }
static void sum(const uint8_t *p, uint32_t n, uint8_t *out) {
  uint16_t a = 0, b = 0;
  for (uint32_t i = 0; i < n; i += 2) { const uint16_t w = (uint16_t)(p[i] << 8 | p[i + 1]); a = (uint16_t)(a + w); b = (uint16_t)(b + (uint16_t)~w); }
  put16(out, a == 0xffff ? 0 : a); put16(out + 2, b == 0xffff ? 0 : b);
}
static void format(uint8_t *d, uint64_t time) {
  memset(d, 0xff, SIZE);
  memset(d + 12, 0, 20); for (int i = 0; i < 8; i++) d[12 + i] = (uint8_t)(time >> (56 - 8 * i));
  int64_t r = (int64_t)time;
  for (int i = 0; i < 12; i++) { r = (int64_t)((uint64_t)r * 1103515245u + 12345u) >> 16; d[i] = (uint8_t)r; r = ((int64_t)((uint64_t)r * 1103515245u + 12345u) >> 16) & 0x7fff; }   /* flash ID is all zero */
  put16(d + 0x20, 0); put16(d + 0x22, SIZE / 0x20000); put16(d + 0x24, 0);                /* device, size in Mbit, encoding */
  sum(d, 0x1fc, d + 0x1fc);
  for (int i = 0; i < 2; i++) { uint8_t *p = d + (1 + i) * SECTOR; put16(p + 0x1ffa, i); sum(p, 0x1ffc, p + 0x1ffc); }
  for (int i = 0; i < 2; i++) { uint8_t *p = d + (3 + i) * SECTOR; memset(p, 0, SECTOR); put16(p + 4, i); put16(p + 6, SIZE / SECTOR - 5); put16(p + 8, 4); sum(p + 4, 0x1ffc, p); }
}
static void save(uint32_t at, uint32_t n) { if (k.f && !(fseek(k.f, (long)at, SEEK_SET) || fwrite(k.d + at, 1, n, k.f) != n || fflush(k.f))) return; if (!card_stats.failed++) fprintf(stderr, "memory card: writing the file failed\n"); }
int card_open(const char *path, uint64_t time) {
  uint8_t *d = calloc(1, SIZE); if (!d) return 0;
  FILE *f = fopen(path, "r+b"); size_t n = 0;
  if (f) { n = fread(d, 1, SIZE, f); if (n != SIZE) { fclose(f); free(d); fprintf(stderr, "memory card: %s is not a 251-block card image; left alone\n", path); return 0; }
    char bak[600]; snprintf(bak, sizeof bak, "%s.bak", path); FILE *b = fopen(bak, "wb"); if (b) { fwrite(d, 1, SIZE, b); fclose(b); }   /* the card as it was at the last start */
  } else { f = fopen(path, "w+b"); if (!f) { free(d); fprintf(stderr, "memory card: cannot create %s\n", path); return 0; } format(d, time); }
  k.f = f; k.d = d; k.status = READY | BUSY | UNLOCKED; card_stats.on = 1;
  if (!n) save(0, SIZE);
  return 1;
}
int card_present(void) { return k.d != NULL; }
int card_irq(void) { if (!k.pending || hw.now < k.done_at) return 0; k.pending = 0; k.status = (uint8_t)((k.status | READY) & ~BUSY); return k.irq_on & 1; }
void card_select(int on) {
  if (on) { k.pos = 0; return; }
  if (k.cmd == 0xf1 && k.pos > 2) { const uint32_t a = k.addr & (SIZE - 1) & ~(SECTOR - 1); memset(k.d + a, 0xff, SECTOR); save(a, SECTOR); card_stats.erases++; k.status = (uint8_t)((k.status | BUSY) & ~READY); }
  else if (k.cmd == 0xf4 && k.pos > 2) { memset(k.d, 0xff, SIZE); save(0, SIZE); k.status = (uint8_t)((k.status | BUSY) & ~READY); }
  else if (k.cmd == 0xf2 && k.pos >= 5) {
    const uint32_t page = k.addr & (SIZE - 1) & ~0x1ffu;
    for (uint32_t i = 0; i < k.pos - 5; i++) { k.d[k.addr & (SIZE - 1)] = k.buf[i & 127]; k.addr = (k.addr & ~0x1ffu) | ((k.addr + 1) & 0x1ff); }
    save(page, 512); card_stats.writes++; k.status = (uint8_t)((k.status | BUSY) & ~READY);
  } else return;
  k.cmd = 0; k.pending = 1; k.done_at = hw.now + 0.1;
}
uint8_t card_byte(uint8_t in) {
  uint8_t out = 0xff; const uint32_t p = k.pos++;
  if (!p) { k.cmd = in; if (in == 0x89) { k.status = (uint8_t)((k.status | READY) & ~0x18); k.pos = 0; } return out; }
  if ((k.cmd == 0x52 || k.cmd == 0xf1 || k.cmd == 0xf2) && p <= 4) {
    if (p == 1) k.addr = (uint32_t)in << 17; else if (p == 2) k.addr |= (uint32_t)in << 9; else if (k.cmd != 0xf1) k.addr |= p == 3 ? (uint32_t)(in & 3) << 7 : in & 0x7fu;
    return out;
  }
  switch (k.cmd) {
    case 0x00: out = p == 1 ? 0x80 : (uint8_t)((SIZE / 0x20000) >> (24 - ((p - 2) & 3) * 8)); break;
    case 0x52: if (p >= 9) { out = k.d[k.addr & (SIZE - 1)]; k.addr = (k.addr & ~0x1ffu) | ((k.addr + 1) & 0x1ff); if (!(k.addr & 0x1ff)) card_stats.reads++; } break;
    case 0x81: if (p == 1) k.irq_on = in; break;
    case 0x83: out = k.status; break;
    case 0x85: out = p & 1 ? 0x21 : 0xc2; break;
    case 0xf2: k.buf[(p - 5) & 127] = in; break;
    default: break;
  }
  return out;
}
