// What a game without a function list needs: entries found from the code itself, and answers for Nintendo's standard sound program (AX).
import { guessFunctions } from '../tools/native-gen.mjs';
import { RT_H } from '../src/recomp-c.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const root = new URL('..', import.meta.url).pathname, dir = root + '.cfuzz/newgame/'; mkdirSync(dir, { recursive: true });
const T = 0x80003100, code = [
  0x9421fff0, 0x7c0802a6, 0x4e800020, 0,         // +00 prologue
  0x38600001, 0x4e800020,                        // +10 leaf, reached through a table in data
  0x38600002, 0x4e800020,                        // +18 leaf, reached through lis/addi
  0x38600003, 0x4e800020,                        // +20 leaf nobody points at: not found
  0x9421ffe0, 0x4e800420, 0x38600004, 0x4e800020,// +28 switch; its case label (+30) follows bctr, not a return: stays a label
  0x3c608000, 0x38633118, 0x4e800020 ];          // +38 lis r3,0x8000 ; addi r3,r3,0x3118
const data = [0x80003110, 0x80003130, 0x12345678, 0x80003102], buf = new Uint8Array(4 * (code.length + data.length)), dv = new DataView(buf.buffer);
[...code, ...data].forEach((w, k) => dv.setUint32(4 * k, w));
const text = [{ addr: T, size: 4 * code.length, off: 0, text: true }], got = [...guessFunctions({ sections: [...text, { addr: 0x80100000, size: 16, off: 4 * code.length, text: false }] }, dv, text)].sort().map((a) => (a - T).toString(16)).join();
if (got !== '0,10,18,28') throw new Error('functions found: ' + got);
writeFileSync(dir + 'ppc_rt.h', RT_H);
writeFileSync(dir + 'main.c', `#include "runtime.h"
#include <stdlib.h>
uint8_t *ppc_mem; CPU cpu;
static void mail(uint32_t m) { hw_write(0xcc005000, 2, m >> 16); hw_write(0xcc005002, 2, m & 0xffff); }
static void want(uint32_t m, int irq) { const int i = hw_read(0xcc00500a, 2) >> 7 & 1; hw_write(0xcc00500a, 2, 0x80); const uint32_t h = hw_read(0xcc005004, 2), l = hw_read(0xcc005006, 2); if ((h << 16 | l) != m || i != irq) { printf("got %04x%04x irq %d, want %08x irq %d\\n", h, l, i, m, irq); exit(1); } }
int main(void) { ppc_mem = calloc(1, RAM_MASK + 65); hw_init(NULL); sound_info.zelda = 0; memcpy(ppc_mem + 0x1000, "123456789", 9);
  hw_write(0xcc00500a, 2, 1); want(0x8071feed, 0);
  const uint32_t boot[] = { 0x80f3a001, 0x1000, 0x80f3c002, 0, 0x80f3a002, 9, 0x80f3b002, 0, 0x80f3d001, 0x10 }; for (int k = 0; k < 10; k++) mail(boot[k]);
  want(0xdcd10000, 1); if (sound_info.crc[0] != 0xcbf43926) { puts("checksum"); return 1; }
  for (int k = 0; k < 3; k++) { mail(0xbabe0180); mail(0x80200000); want(0xdcd10002, 1); mail(0xcdd10003); }
  mail(0xcdd10000); want(0xdcd10001, 1);
  mail(0xcdd10001); for (int k = 0; k < 10; k++) mail(k == 0 ? 0x1000 : k == 1 ? 9 : 0); want(0xdcd10000, 1);
  mail(0xcdd10002); want(0x8071feed, 0); for (int k = 0; k < 10; k++) mail(boot[k]); want(0xdcd10000, 1);
  if (sound_info.lists != 3 || sound_info.boots != 3 || sound_info.nother) { puts("counts"); return 1; } return 0; }`);
execFileSync('gcc', ['-O1', '-w', '-I' + dir, '-I' + root + 'native', '-o', dir + 't', dir + 'main.c', ...['hw.c', 'card.c', 'zelda_ucode.c', 'gx.c', 'disc.c', 'rvz.c', 'third_party/zstddeclib.c'].map((f) => root + 'native/' + f), '-lm']);
execFileSync(dir + 't', { stdio: 'inherit' });
console.log('new game test OK');
