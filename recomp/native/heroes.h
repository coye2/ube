#ifndef HEROES_H
#define HEROES_H
#include <stdint.h>
struct Disc; extern int heroes_on, heroes_pick[4]; extern uint32_t heroes_room;   /* on before rt_boot; who is player 1-4: 0 Danny 1 SpongeBob 2 Timmy 3 Sam 4 Sandy 5 Patrick, -1 = the level decides */
uint32_t heroes_table(struct Disc *d, const uint8_t *fst, uint32_t size, uint8_t **res); int heroes_read(uint64_t off, uint32_t len, uint8_t *dst); int heroes_named(const char *s);
#endif
