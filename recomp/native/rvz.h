#pragma once
#include <stdint.h>
#include <stdio.h>
typedef struct Rvz Rvz;
Rvz *rvz_open(FILE *f, char *err, size_t errn);
void rvz_read(Rvz *r, uint64_t off, uint32_t len, uint8_t *dst);
