// Differential test of native/hw.c + gx.c against src/hw.js: the same random device traffic goes to both,
// and every read, the interrupt causes, guest RAM and the GX state must match.
import { Hardware } from '../src/hw.js';
import { openDiscSync } from '../src/disc.js';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const N = +(process.argv[2] ?? 20000), root = new URL('..', import.meta.url).pathname, dir = root + '.cfuzz/hw/'; mkdirSync(dir, { recursive: true });
let s = +(process.argv[3] ?? 99); const R = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return s >>> 0; }, rnd = (n) => R() % n, pick = (a) => a[rnd(a.length)];
const SZ = 0x02000000, mem = new Uint8Array(SZ), P = (a) => a & (SZ - 1);
for (let k = 0; k < 0x10000; k++) mem[k] = R(); const mem0 = mem.slice(0, 0x10000);
const disc = new Uint8Array(0x40000); for (let k = 0; k < disc.length; k++) disc[k] = R(); disc.set([0xc2, 0x33, 0x9f, 0x3d], 0x1c); disc.set([1, 2, 3, 4]);
let now = 0;
const hw = new Hardware({ ram: { read: (a, n) => mem.slice(P(a), P(a) + n), write: (a, b) => mem.set(b, P(a)) }, aram: new Uint8Array(0x1000000), now: () => Date.UTC(2000, 0, 1) + 777000 + now, disc: openDiscSync((a, b) => { const o = new Uint8Array(b - a); o.set(disc.subarray(a, b)); return o; }) });
hw.aiNow = () => now;
const ops = [], expect = [], B = 0xcc000000;
const w = (a, n, v) => { ops.push(1, B + a, n, v >>> 0); hw.write(B + a, n, v >>> 0); }, r = (a, n = 4) => { ops.push(2, B + a, n, 0); expect.push(hw.read(B + a, n) >>> 0); };
const tick = (ms) => { now += ms; ops.push(3, ms, 0, 0); hw.update(now); expect.push(hw.pending() >>> 0); };
const gx = (...bytes) => { for (let k = 0; k < bytes.length;) { const n = bytes.length - k >= 4 && rnd(2) ? 4 : bytes.length - k >= 2 && rnd(2) ? 2 : 1; let v = 0; for (let j = 0; j < n; j++) v = (v << 8 | bytes[k++]) >>> 0; w(0x8000, n, v); } };
const be = (v) => [v >>> 24, v >>> 16 & 255, v >>> 8 & 255, v & 255], raddr = () => rnd(0x400) * 32;            // below the display list at 0x9000
const mail = (m) => { w(0x5000, 2, m >>> 16); w(0x5002, 2, m & 0xffff); };
w(0x3004, 4, 0xffffffff);
// a display list in RAM: BP + CP writes
[0x61, 0x28, 0, 0, 7, 0x08, 0x30, 1, 2, 3, 4, 0, 0].forEach((b, k) => { mem[0x9000 + k] = b; mem0[0x9000 + k] = b; });
for (let k = 0; k < N; k++) switch (rnd(17)) {
  case 16: w(0x6480, 4, pick([0, 0x40030000, 0x41000000, 0x42000000, 0xff000000, R()])); w(0x6430, 4, pick([0, 0x80, 0xf0, R()])); w(0x6434, 4, (R() & 0xf0000000 | pick([1, 1, 3, 5, 0]) | pick([3, 10, 8, 0]) << 8) >>> 0); for (const a of [0x6434, 0x6438, 0x6480, 0x6484, 0x6488]) r(a); if (rnd(2)) w(0x6438, 4, R()); if (rnd(2)) tick(17); r(pick([0x6404, 0x6408])); r(0x6434); r(0x3000); break;   // SI: controller commands and polling
  case 0: w(0x6800, 4, pick([0, 0x80, 0x100, 0x200]) | R() & 0xc0f); break;                                   // EXI select / masks / acks
  case 1: w(0x6800, 4, 0); w(0x6800, 4, 0x100 | R() & 0xf); w(0x6810, 4, pick([0x20000000, 0x20000100, 0xa0000100, 0xa0010000, R()])); w(0x680c, 4, 1 | 1 << 2 | 3 << 4); for (let j = 0; j < 3; j++) { if (rnd(2)) w(0x6810, 4, R()); w(0x680c, 4, 1 | rnd(3) << 2 | rnd(4) << 4); r(0x6810); } break;
  case 2: w(0x6804, 4, raddr()); w(0x6808, 4, rnd(3) * 32); w(0x680c, 4, 3 | rnd(2) << 2); break;
  case 3: w(0x6008, 4, pick([0xa8000000, 0xa8000000, 0x12000000, 0xe0000000, 0xe3000000])); w(0x600c, 4, rnd(0x11000)); w(0x6010, 4, rnd(20) * 32); w(0x6014, 4, raddr()); w(0x601c, 4, rnd(4)); r(0x6018); break;
  case 4: w(0x6000, 4, R() & 0x7e); r(0x6000); r(0x3000); break;
  case 5: w(0x5020, 4, raddr()); w(0x5024, 4, pick([rnd(0x400) * 32, 0x1000000 - 64, 0x1000000, 0x1400000])); if (rnd(2)) w(0x5028, 4, (rnd(2) << 31 | rnd(8) * 32) >>> 0); else { w(0x5028, 2, rnd(2) << 15); w(0x502a, 2, rnd(8) * 32); } r(0x500a, 2); break;
  case 6: w(0x500a, 2, R() & 0xbfd | (rnd(12) ? 0 : 1)); r(0x5008); break;
  case 7: w(0x500a, 2, 0x155 | 1); for (const m of [0x80f3a001, 5, 0x80f3d001, 0]) mail(m); r(0x5004, 2); r(0x5006, 2); break;
  case 8: { const n = 1 + rnd(4); mail(n); mail(pick([0x82014000, 0x81000040, 0x80000000, R()])); for (let j = 1; j < n; j++) mail(R()); break; }
  case 9: r(0x5004, pick([2, 4])); r(0x5006, 2); break;
  case 10: w(0x6c00, 4, R() & 0x3f); w(0x6c0c, 4, rnd(3000)); r(0x6c08); r(0x6c00); break;
  case 11: w(0x2030 + 4 * rnd(4), 4, (rnd(2) << 28 | rnd(500)) >>> 0); r(0x202c, pick([2, 4])); r(0x3000); break;
  case 12: tick(rnd(60)); r(0x6c08); break;
  case 13: { const a = pick([0x2000, 0x1000, 0x3000, 0x5000, 0x5010, 0x6400, 0x0000]) + rnd(0x30), n = pick([1, 2, 4]); if (n > 1 && a % n) break; if (rnd(2) && a < 0x6400 && (a < 0x5000 || a >= 0x5010) && (a & ~3) !== 0x3004 && (a < 0x5020 || a >= 0x5040)) w(a, n, n === 4 ? R() : R() & (n === 2 ? 0xffff : 0xff)); r(a, n); break; }
  case 14: gx(0x08, pick([0x50, 0x60, 0x70, 0x71, 0x80, 0x90, rnd(256)]), ...be(R())); if (rnd(2)) gx(0x61, ...be((pick([0x45, 0x47, 0x48, 0xfe, 0x52, rnd(256)]) << 24 | R() & 0xffffff) >>> 0)); w(0x100a, 2, R() & 0xf); r(0x100a, 2); r(0x100e, 2); break;
  default: if (rnd(3) === 0) { const n = rnd(5); gx(0x10, 0, n, rnd(0x11), rnd(256)); for (let j = 0; j <= n; j++) gx(...be(R())); }
    else if (rnd(2)) { const op = 0x80 + rnd(8) * 8 + rnd(2), n = rnd(6), vs = hw.gx.vertexSize(op & 7); gx(op, 0, n); for (let j = 0; j < n * vs; j++) w(0x8000, 1, rnd(256)); }
    else gx(...pick([[0], [0x48], [0x20, 1, 2, 3, 4], [0x40, ...be(0x9000), ...be(13)], [0x77]])); break;
}
writeFileSync(dir + 'ops.bin', Buffer.from(new Uint32Array(ops.map((v) => v >>> 0)).buffer)); writeFileSync(dir + 'ram.bin', mem0); writeFileSync(dir + 'disc.iso', disc);
writeFileSync(dir + 'main.c', `#include "runtime.h"
#include <stdlib.h>
uint8_t *ppc_mem; CPU cpu;
int main(int c, char **v) { char e[200]; ppc_mem = calloc(1, RAM_MASK + 65); FILE *f = fopen(v[1], "rb"), *o = fopen(v[4], "wb"), *m = fopen(v[2], "rb"); fread(ppc_mem, 1, 65536, m);
  Disc *d = disc_open(v[3], e, 200); if (!d) { puts(e); return 1; } hw_init(d); hw.rtc = 777; uint32_t q[4], x;
  while (fread(q, 4, 4, f) == 4) { if (q[0] == 1) hw_write(q[1], q[2], q[3]); else { if (q[0] == 2) x = hw_read(q[1], q[2]); else { hw.now += q[1]; hw_update(); x = hw_pending(); } fwrite(&x, 4, 1, o); } }
  uint32_t st[] = { hw.gx.stats.draws, hw.gx.stats.vertices, hw.gx.stats.bp, hw.gx.stats.cp, hw.gx.stats.xf, hw.gx.stats.lists, hw.gx.stats.draw_done, hw.gx.stats.tokens, hw.gx.stats.xfb_copies, hw.gx.stats.bad, hw.retraces };
  fwrite(st, 4, 11, o); fwrite(hw.gx.cp, 4, 256, o); fwrite(hw.gx.bp, 4, 256, o); fwrite(hw.gx.xf, 4, 0x1100, o); fwrite(ppc_mem, 1, 1 << 20, o); fclose(o); return 0; }`);
execFileSync('node', ['-e', `import('${root}src/recomp-c.js').then(m=>require('fs').writeFileSync('${dir}ppc_rt.h',m.RT_H))`]);
execFileSync('gcc', ['-O1', '-g', '-w', '-fsanitize=address,undefined', '-fno-sanitize-recover=undefined', '-I' + dir, '-I' + root + 'native', '-o', dir + 't', dir + 'main.c', ...['hw.c', 'card.c', 'zelda_ucode.c', 'ax_ucode.c', 'gx.c', 'disc.c', 'rvz.c', 'third_party/zstddeclib.c'].map((x) => root + 'native/' + x), '-lm'], { stdio: 'inherit' });
execFileSync(dir + 't', ['ops.bin', 'ram.bin', 'disc.iso', 'out.bin'].map((x) => dir + x), { stdio: 'inherit', env: { ...process.env, ASAN_OPTIONS: 'detect_leaks=0' } });
const out = readFileSync(dir + 'out.bin'), u = (k) => out.readUInt32LE(4 * k); let bad = 0;
const fail = (m) => { if (bad++ < 5) console.log('native-hw WRONG:', m); };
let q = 0; for (let k = 0; k < ops.length; k += 4) if (ops[k] !== 1) { if (u(q) !== expect[q]) fail(`op ${k / 4} ${ops[k] === 2 ? 'read ' + ops[k + 1].toString(16) + '/' + ops[k + 2] : 'pending'}: C ${u(q).toString(16)} js ${expect[q].toString(16)}`); q++; }
const g = hw.gx.stats; [g.draws, g.vertices, g.bp, g.cp, g.xf, g.lists, g.drawDone, g.tokens, g.xfbCopies ?? 0, g.bad, hw.retraces].forEach((v, k) => { if (u(q + k) !== v) fail(`stat ${k}: C ${u(q + k)} js ${v}`); }); q += 11;
for (const [n, a] of [['cp', hw.gx.cp], ['bp', hw.gx.bp], ['xf', hw.gx.xf]]) { for (let k = 0; k < a.length; k++) if (u(q + k) !== a[k]) { fail(`${n}[${k.toString(16)}]`); break; } q += a.length; }
if (Buffer.compare(out.subarray(4 * q), Buffer.from(mem.buffer, 0, 1 << 20))) fail('guest RAM');
console.log(`native-hw: ${ops.length / 4} operations, ${expect.length} results compared, ${g.draws} draws, ${g.lists} lists: ${bad ? bad + ' WRONG' : 'hw.c matches hw.js OK'}`); process.exit(bad ? 1 : 0);
