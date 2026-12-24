/* Volcano Island: any hero in any level.
 * (1) Files. A level's folder holds only its own heroes' models, and its FileList.txt names what to load. The disc's file table is extended in memory: every level
 *     gets the missing heroes' files (read from the levels that have them) and a longer FileList.txt. The disc image itself is never touched.
 *     Each animation library (.tkl) carries a name, and models name the library they belong to; the added ones get names of their own.
 *     (The game itself fetches <group>.trj, not the single files; the name in the packed models is in clear, see GROUP.)
 * (2) Objects. The level creates its objects by class name (7f0c521c); magma_create answers for heroes with the chosen ones and adds more.
 * What is known about the game's code: HANDOFF.md, "four players and character select". */
#include "runtime.h"
#include "heroes.h"
#include <stdlib.h>
#include <string.h>
#include <ctype.h>
int heroes_on, heroes_pick[4] = { -1, -1, -1, -1 };
static const char *const CLASS[6] = { "ADanny", "ABob", "ATimmy", "ASam", "ASandy", "APatrick" };   /* the numbers of gxa.c and icons/people.txt */
#define VBASE 0x60000000u
#define SLOT 0x100000u
/* a group = one animation library (.tkl), its textures (.ttl), its models (.trb), and the packed file the game really loads (.trj: textures and models in one).
 * `as` has as many letters as `lib`: the name is changed in place, inside the packed data too. `has`: the level needs nothing when it holds this file. */
static const struct { int hero; const char *has, *dir, *lib, *as, *models[4]; } GROUP[] = {
  { 5, "patrick.trb", "Bonus05", "players", "heropat", { "patrick.trb" } },
  { 2, "timmy.trb", "Bonus03", "avatars", "herotim", { "timmy.trb" } },
  { 2, "cosmo.trb", "A02L01_ruinforest", "fairies", "herofai", { "cosmo.trb", "prop_cmallet.trb", "wanda.trb" } },
  { 4, "sandy.trb", "A02L02_vegtown", "avatars", "herosan", { "sandy.trb", "sandy_diving.trb" } },
  { 4, "sandy_glove_l.trb", "A02L02_vegtown", "sandygloves", "herosgloves", { "sandy_glove_l.trb", "sandy_glove_r.trb" } },
  { 3, "samantha.trb", "A02L01_ruinforest", "avatars", "herosam", { "samantha.trb" } } };
enum { NGROUP = sizeof GROUP / sizeof *GROUP };

typedef struct { const char *name; int dir; uint32_t off, size, next; } Node;
static Node *nodes; static uint32_t nnodes; static char *names;
static struct { uint32_t off, size; const char *as, *was; uint8_t *text, *data; } vf[256]; static uint32_t nvf; static Disc *from;
static uint32_t be(const uint8_t *p) { return (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3]; }
static void put(uint8_t *p, uint32_t v) { p[0] = (uint8_t)(v >> 24); p[1] = (uint8_t)(v >> 16); p[2] = (uint8_t)(v >> 8); p[3] = (uint8_t)v; }
static int same(const char *a, const char *b) { while (*a && tolower((unsigned char)*a) == tolower((unsigned char)*b)) { a++; b++; } return !*a && !*b; }
static uint32_t child(uint32_t dir, const char *name) { for (uint32_t k = dir + 1; k < nodes[dir].next; k = nodes[k].dir ? nodes[k].next : k + 1) if (same(nodes[k].name, name)) return k; return 0; }
static uint32_t virt(uint32_t off, uint32_t size, const char *was, const char *as, uint8_t *text) {        /* one file served from here: a disc file with its library renamed, or a text */
  if (!text) for (uint32_t k = 0; k < nvf; k++) if (vf[k].off == off && !vf[k].text) return VBASE + k * SLOT;
  if (nvf == 256 || size > SLOT) return 0;
  vf[nvf].off = off; vf[nvf].size = size; vf[nvf].as = as; vf[nvf].was = was; vf[nvf].text = text; return VBASE + nvf++ * SLOT;
}
/* The pack's list of symbols ("BMYS", size, count, then 12 bytes each: section, place of the name, 0, checksum, place) names the textures "<group>_TTL". 1 = renamed. */
static uint16_t sum_of(const char *t) { uint16_t h = 0; while (*t) h = (uint16_t)(h * 31 + (uint8_t)*t++); return h; }
static int symbol(uint8_t *b, uint32_t n, const char *was, const char *as) {
  char old[48], now[48]; snprintf(old, 48, "%s_TTL", was); snprintf(now, 48, "%s_TTL", as); const uint32_t l = (uint32_t)strlen(old);
  for (uint32_t p = 0; p + 12 < n; p += 4) if (!memcmp(b + p, "BMYS", 4)) {
    const uint32_t count = be(b + p + 8), first = p + 12; if (count > 4096 || first + 12 * count > n) continue; const uint32_t text = first + 12 * count;
    for (uint32_t k = 0; k < count; k++) { uint8_t *e = b + first + 12 * k; const uint32_t at = text + (e[2] << 8 | e[3]); if (at + l >= n) continue; char t[48] = ""; memcpy(t, b + at, l + 1); if (!same(t, old)) continue;
      const uint16_t h = (uint16_t)(e[6] << 8 | e[7]); memcpy(b + at, now, l); if (h != sum_of(t)) return 2; const uint16_t g = sum_of(now); e[6] = (uint8_t)(g >> 8); e[7] = (uint8_t)g; return 1; }
  }
  return 0;
}
int heroes_read(uint64_t off, uint32_t len, uint8_t *dst) {
  if (off < VBASE || off >= VBASE + (uint64_t)nvf * SLOT) return 0; const uint32_t k = (uint32_t)(off - VBASE) / SLOT, at = (uint32_t)(off - VBASE) % SLOT;
  if (!vf[k].data) {
    if (vf[k].text) vf[k].data = vf[k].text;
    else {
      const uint32_t n = vf[k].size; uint8_t *b = calloc(1, n + 64); if (!b) return 0; disc_read(from, vf[k].off, n, b); const char *w = vf[k].was, *a = vf[k].as; const uint32_t l = (uint32_t)strlen(a); int hits = 0;
      if (!memcmp(b, "LKPT", 4)) { memcpy(b + 12, a, l); hits++; }                                                /* the library itself */
      else for (uint32_t p = 0; p + 80 < n; p += 4 * !memcmp(b + p, "LDMT", 4) + 1) if (!memcmp(b + p, "LDMT", 4))   /* models: the name follows close behind, packed (as a run of plain letters) or not */
        for (uint32_t q = p + 4; q < p + 24; q++) { uint32_t m = 0; while (m < l && tolower(b[q + m]) == w[m]) m++; if (m == l) { memcpy(b + q, a, l); hits++; break; } }
      const int sym = memcmp(b, "LKPT", 4) ? symbol(b, n, w, a) : 1; if (sym != 1) fprintf(stderr, "heroes: %s: texture symbol %s\n", a, sym ? "has another checksum than expected" : "not found");
      fprintf(stderr, "heroes: %s.%s loaded, name changed %d times\n", a, !memcmp(b, "LKPT", 4) ? "tkl" : "pack", hits);
      vf[k].data = b;
    }
  }
  memset(dst, 0, len); if (at < vf[k].size) memcpy(dst, vf[k].data + at, vf[k].size - at < len ? vf[k].size - at : len); return 1;
}
static uint8_t *out; static uint32_t nout, strs, cap; static char *pool;
static uint32_t emit(int dir, const char *name, uint32_t a, uint32_t b) {
  const uint32_t l = (uint32_t)strlen(name) + 1; put(out + 12 * nout, (dir ? 0x01000000u : 0) | strs); put(out + 12 * nout + 4, a); put(out + 12 * nout + 8, b); if (strs + l <= cap) memcpy(pool + strs, name, l); strs += l; return nout++;
}
static void extend(uint32_t dir, uint32_t list, uint32_t *loff, uint32_t *lsize, int write) {            /* the added files of one level: first counted into its list, then written as entries */
  static char add[2048]; if (!write) { add[0] = 0; }
  for (int g = 0; g < NGROUP; g++) {
    int wanted = 0; for (int k = 0; k < 4; k++) wanted |= heroes_pick[k] == GROUP[g].hero; if (!wanted) continue;
    const uint32_t data = child(0, "Data"), src = data ? child(data, GROUP[g].dir) : 0; if (!src || child(dir, GROUP[g].has)) continue;
    char lib[2][40]; snprintf(lib[0], 40, "%s.tkl", GROUP[g].lib); snprintf(lib[1], 40, "%s.ttl", GROUP[g].lib); const uint32_t tk = child(src, lib[0]), tt = child(src, lib[1]); if (!tk || !tt) continue;
    static const char *const ext[2] = { ".tkl", ".ttl" }; char pk[40], pas[40]; snprintf(pk, 40, "%s.trj", GROUP[g].lib); snprintf(pas, 40, "%s.trj", GROUP[g].as); const uint32_t tj = child(src, pk); if (!tj) continue;
    if (write) emit(0, pas, virt(nodes[tj].off, nodes[tj].size, GROUP[g].lib, GROUP[g].as, NULL), nodes[tj].size);
    for (int e = 0; e < 2; e++) { char as[40]; snprintf(as, 40, "%s%s", GROUP[g].as, ext[e]); const Node *s = &nodes[e ? tt : tk]; if (write) emit(0, as, e ? s->off : virt(s->off, s->size, GROUP[g].lib, GROUP[g].as, NULL), s->size); else { strcat(add, as); strcat(add, "\r\n"); } }
    for (int m = 0; m < 4 && GROUP[g].models[m]; m++) { const uint32_t f = child(src, GROUP[g].models[m]); if (!f || child(dir, GROUP[g].models[m])) continue; if (write) emit(0, GROUP[g].models[m], virt(nodes[f].off, nodes[f].size, GROUP[g].lib, GROUP[g].as, NULL), nodes[f].size); else { strcat(add, GROUP[g].models[m]); strcat(add, "\r\n"); } }
  }
  if (write || !add[0]) return;
  const uint32_t n = nodes[list].size, l = (uint32_t)strlen(add); uint8_t *t = calloc(1, n + l + 4); if (!t) return; disc_read(from, nodes[list].off, n, t);
  uint32_t e = n; while (e && (t[e - 1] == 0 || t[e - 1] == '\n' || t[e - 1] == '\r' || t[e - 1] == ' ')) e--; const int crlf = memchr(t, '\r', n) != NULL; if (crlf) t[e++] = '\r'; t[e++] = '\n';
  for (const char *p = add; *p; p++) if (*p != '\r' || crlf) t[e++] = (uint8_t)*p;
  const uint32_t v = virt(0, e, NULL, NULL, t); if (v) { *loff = v; *lsize = e; }
}
static void walk(uint32_t i, uint32_t parent) {
  const uint32_t me = emit(1, nodes[i].name, parent, 0), data = child(0, "Data"); const int level = i && data && i > data && i < nodes[data].next && nodes[i].name[0] == 'A' && nodes[i].name[1] == '0' && child(i, "FileList.txt");
  const uint32_t list = level ? child(i, "FileList.txt") : 0; uint32_t lo = 0, ls = 0; if (list) extend(i, list, &lo, &ls, 0);
  for (uint32_t k = i + 1; k < nodes[i].next; k = nodes[k].dir ? nodes[k].next : k + 1) if (nodes[k].dir) walk(k, me); else emit(0, nodes[k].name, k == list && lo ? lo : nodes[k].off, k == list && lo ? ls : nodes[k].size);
  if (lo) extend(i, list, &lo, &ls, 1);
  put(out + 12 * me + 8, nout);
}
uint32_t heroes_table(Disc *d, const uint8_t *fst, uint32_t size, uint8_t **res) {        /* the longer file table; 0 = leave the disc's as it is */
  if (!heroes_on || size < 24) return 0; nnodes = be(fst + 8); if (nnodes < 2 || nnodes > size / 12) return 0; from = d; nvf = 0;
  nodes = calloc(nnodes + 1, sizeof *nodes); names = calloc(1, size + 1); if (!nodes || !names) return 0; memcpy(names, fst, size); const uint32_t s0 = 12 * nnodes;
  for (uint32_t k = 0; k < nnodes; k++) { const uint8_t *e = fst + 12 * k; const uint32_t s = be(e) & 0xffffff; nodes[k] = (Node){ k && s0 + s < size ? names + s0 + s : "", e[0] != 0, be(e + 4), be(e + 8), e[0] ? be(e + 8) : k + 1 }; if (nodes[k].next <= k || nodes[k].next > nnodes) return 0; }
  cap = size + 0x10000; out = calloc(1, 12 * (nnodes + 2048)); pool = calloc(1, cap); if (!out || !pool) return 0; nout = strs = 0; walk(0, 0);
  if (nout > nnodes + 2048 || strs > cap) return 0;
  uint8_t *r = calloc(1, 12 * nout + strs + 4); if (!r) return 0; memcpy(r, out, 12 * nout); memcpy(r + 12 * nout, pool, strs); *res = r;
  fprintf(stderr, "heroes: %u files added in the file table, %u kinds, %u bytes more\n", nout - nnodes, nvf, 12 * nout + strs - size); free(out); free(pool); disc_extra = heroes_read; return 12 * nout + strs;
}

/* ---- objects ---- */
uint32_t heroes_room;                                                      /* 0x100 bytes of the game's memory for our own use */
static int last_at = 1 << 30, made, more;
static void gcopy(uint32_t to, uint32_t src, int words) { for (int k = 0; k < words; k++) ST32(to + 4 * k, LD32(src + 4 * k)); }
static uint32_t callv(CPU *c, uint32_t obj, uint32_t slot, uint32_t a) { const uint32_t t = LD32(obj); c->r[3] = obj + (int16_t)(LD32(t + slot) >> 16); c->r[4] = a; ppc_call(c, LD32(t + slot + 4)); return c->r[3]; }
static void text_at(uint32_t a, const char *s) { uint32_t w[4] = { 0 }; char b[16] = ""; strncpy(b, s, 15); for (int k = 0; k < 4; k++) { w[k] = be((const uint8_t *)b + 4 * k); ST32(a + 4 * k, w[k]); } }
static int hero_of(uint32_t a) { char b[16] = ""; if (a < 0x80000000u || a > 0x81ffbff0u) return -1; for (int k = 0; k < 15; k++) { b[k] = (char)LD8(a + k); if (!b[k]) break; } for (int k = 0; k < 6; k++) if (!strcmp(b, CLASS[k])) return k; return -1; }
void magma_create(CPU *c, void (*game)(CPU *)) {                          /* 7f0c521c(entities, class name) */
  const int who = heroes_on && heroes_room && c->lr == 0x7f0c75f8u ? hero_of(c->r[4]) : -1; if (who < 0) { game(c); return; }
  const uint32_t rec = c->r[30], mgr = c->r[3]; const int at = (int)LD32(c->r[29] + 0x10); if (at < last_at) { made = more = 0; } last_at = at;
  const int want = made < 2 && heroes_pick[made] >= 0 ? heroes_pick[made] : who; made++;
  if (want != who) { text_at(heroes_room, CLASS[want]); c->r[4] = heroes_room; }
  game(c); const uint32_t obj = c->r[3]; fprintf(stderr, "heroes: the level's %s is %s at %08x\n", CLASS[who], CLASS[want], obj);
  if (!more) { more = 1;
    for (int k = 2; k < 4; k++) if (heroes_pick[k] >= 0) {                  /* the rest of what 7f0c74cc does with every object, a step beside the first hero */
      text_at(heroes_room, CLASS[heroes_pick[k]]); c->r[3] = mgr; c->r[4] = heroes_room; game(c); const uint32_t o = c->r[3], m = LD32(rec + 12);
      callv(c, o, 0x50, rec); gcopy(heroes_room + 0x20, LD32(rec + 16), 4); callv(c, o, 0xd8, heroes_room + 0x20);
      gcopy(heroes_room + 0x40, m, 16); { uint32_t v = LD32(heroes_room + 0x70); float x; memcpy(&x, &v, 4); x += k == 2 ? 1.2f : -1.2f; memcpy(&v, &x, 4); ST32(heroes_room + 0x70, v); }
      callv(c, o, 0x78, heroes_room + 0x40); callv(c, o, 0x68, heroes_room + 0x70); c->r[3] = LD32(0x80135530u); c->r[4] = o; c->r[5] = 0; ppc_call(c, 0x7f0c6a88u); callv(c, o, 0xb8, 0);
      fprintf(stderr, "heroes: added %s at %08x\n", CLASS[heroes_pick[k]], o);
    } }
  c->r[3] = obj;
}
void magma_alloc(CPU *c, void (*game)(CPU *)) {                           /* 7f176a30(size, heap, ...): says when the game runs out of memory */
  static int told; static uint32_t top; const uint32_t n = c->r[3], heap = c->r[4], lr = c->lr; game(c); if (c->r[3] > top && c->r[3] < 0x82000000u) top = c->r[3];
  if (!c->r[3] && told++ < 6) fprintf(stderr, "heroes: no memory for %u bytes (heap %08x) asked at %08x; highest address given so far %08x, arena %08x-%08x\n", n, heap, lr, top, LD32(0x80000030u), LD32(0x80000034u));
}
int heroes_named(const char *s) { static const char *const N[6] = { "danny", "spongebob", "timmy", "sam", "sandy", "patrick" }; for (int k = 0; k < 6; k++) if (same(N[k], s)) return k; return -1; }
