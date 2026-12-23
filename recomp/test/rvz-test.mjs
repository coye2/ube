// RVZ discs: a synthetic GameCube disc is packed the way Dolphin does it (zstd groups, zero groups, padding stored as
// generator seeds), then read back by native/rvz.c and tools/gcdisc.mjs and compared with the plain disc. Then the
// whole pipeline: .rvz -> tools/native-gen.mjs (main.dol + RELs, Yaz0 and RARC) -> compiler -> boot from the .rvz.
// The encoder here was checked with an independent reader: `NOD=/path/to/nodtool node test/rvz-test.mjs` repeats that.
import { writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { lfg, openImage, discRels } from '../tools/gcdisc.mjs';
import { RT_H } from '../src/recomp-c.js';
import { Asm } from './asm.js';
if (!zlib.zstdCompressSync) { console.log('rvz tests skipped: Node 22.15+ needed'); process.exit(0); }
const root = new URL('..', import.meta.url).pathname, dir = root + '.cfuzz/rvz/', [CC, ...CCA] = (process.env.CC ?? 'gcc').split(' '), RUN = process.env.RUN ? [process.env.RUN] : []; rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
let s = 77; const R = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return s >>> 0; }, rnd = (n) => R() % n;
const fail = (m) => { console.log('rvz WRONG:', m); process.exit(1); };

// ---- the disc ----
const A = new Asm(0x80003100);
A.label('main').li(3, 1).li(4, 10).mtctr(4).label('l').mullw(3, 3, 4).addi(4, 4, -1).bdnz('l').blr();
const code = A.words(), SIZE = 0x230000 + 0x1234, disc = Buffer.alloc(SIZE), junk = [], u32 = (o, v) => disc.writeUInt32BE(v >>> 0, o);
disc.write('GTST01'); u32(0x1c, 0xc2339f3d); disc.write('RVZ test disc', 0x20);
const DOL = 0x2440; u32(0x420, DOL); u32(DOL, 0x100); u32(DOL + 0x48, A.base); u32(DOL + 0x90, code.length * 4); u32(DOL + 0xe0, A.base); code.forEach((w, k) => u32(DOL + 0x100 + 4 * k, w));
const rel = (id) => { const b = Buffer.alloc(0x100); const w = (o, v) => b.writeUInt32BE(v >>> 0, o); w(0, id); w(0x0c, 2); w(0x10, 0x40); w(0x28, 0xf0); w(0x48, 0x81); w(0x4c, 8); w(0x80, 0x38630001); w(0x84, 0x4e800020); return b; };
const yaz = (b) => { const o = [Buffer.from('Yaz0'), Buffer.alloc(12)]; o[1].writeUInt32BE(b.length); for (let k = 0; k < b.length; k += 8) o.push(Buffer.from([0xff]), b.subarray(k, k + 8)); return Buffer.concat(o); };
const arc = (name, b) => { const h = Buffer.alloc(0xa0), w = (o, v) => h.writeUInt32BE(v, o); h.write('RARC'); w(4, 0xa0 + b.length); w(8, 0x20); w(0xc, 0x80); w(0x20, 1); w(0x24, 0x20); w(0x28, 2); w(0x2c, 0x30); w(0x30, 0x20); w(0x34, 0x58);
  w(0x54, 0x02000000); w(0x64 + 4, 0x11000002); w(0x64 + 8, 0); w(0x64 + 12, b.length); h.write('.\0' + name + '\0', 0x78); return Buffer.concat([h, b]); };
const files = [['rels', null], ['d_a_loose.rel', yaz(rel(7)), 0x10000], ['RELS.arc', arc('d_a_arc.rel', yaz(rel(9))), 0x12000]];
{ const strs = files.map((f) => f[0]).join('\0') + '\0', FST = 0x3000; let so = 0; u32(0x424, FST); u32(0x428, 48 + strs.length); u32(0x42c, 48 + strs.length); u32(FST, 0x01000000); u32(FST + 8, 4); disc.write(strs, FST + 48, 'latin1');
  files.forEach(([n, b, off], k) => { const e = FST + 12 * (k + 1); u32(e, (b ? 0 : 0x01000000) | so); u32(e + 4, b ? off : 0); u32(e + 8, b ? b.length : 3); if (b) b.copy(disc, off); so += n.length + 1; }); }
for (let k = 0x20000; k < 0x60000; k++) disc[k] = R();                                 // incompressible
for (let k = 0xc0000; k < 0x100000; k++) disc[k] = (k >> 5) & 0x3f;                     // compressible; 0x60000-0xc0000 stays zero
// padding, reseeded every 32 KiB as on a real disc, with awkward start and end offsets
for (const [a, b] of [[0x100abc, 0x1a4321], [0x1c0010, 0x230000], [0x230500, SIZE]]) for (let p = a; p < b;) {
  const e = Math.min(b, (Math.floor(p / 0x8000) + 1) * 0x8000), seed = Buffer.alloc(68); for (let k = 0; k < 68; k++) seed[k] = R();
  disc.set(lfg(seed, p % 0x8000, e - p), p); junk.push([p, e, seed]); p = e;
}
// ---- encoder ----
function encode(chunk, comp) {
  const be = (n, ...f) => { const b = Buffer.alloc(n); for (const [o, v, big] of f) big ? b.writeBigUInt64BE(BigInt(v), o) : b.writeUInt32BE(v >>> 0, o); return b; }, sha = (b) => createHash('sha1').update(b).digest();
  const z = (b) => (comp === 5 ? zlib.zstdCompressSync(b) : b), out = [Buffer.alloc(0x48 + 0xdc)], groups = []; let at = out[0].length, packedN = 0;
  const put = (b) => { const o = at, pad = -b.length & 3; out.push(b, Buffer.alloc(pad)); at += b.length + pad; return o; };
  for (let p = 0; p < SIZE; p += chunk) {
    const e = Math.min(SIZE, p + chunk), data = disc.subarray(p, e); if (!data.some((v) => v)) { groups.push([0, 0, 0]); continue; }
    const js = junk.filter(([a, b]) => a < e && b > p), parts = []; let q = p;
    for (const [a, b, seed] of js) { const x = Math.max(a, p), y = Math.min(b, e); if (x > q) parts.push(be(4, [0, x - q]), disc.subarray(q, x)); parts.push(be(4, [0, 0x80000000 + y - x]), seed); q = y; }
    if (js.length && q < e) parts.push(be(4, [0, e - q]), disc.subarray(q, e));
    const body = js.length ? Buffer.concat(parts) : data, c = z(body), useC = comp === 5 && c.length < body.length, st = useC ? c : body; if (js.length) packedN++;
    groups.push([put(st) / 4, st.length + (useC ? 0x80000000 : 0), js.length ? body.length : 0]);
  }
  const raws = z(be(0x18, [0, 0x80, 1], [8, SIZE - 0x80, 1], [16, 0], [20, groups.length])), gt = z(Buffer.concat(groups.map((g) => be(12, [0, g[0]], [4, g[1]], [8, g[2]])))), ro = put(raws), go = put(gt);
  const d = be(0xdc, [0, 1], [4, comp], [8, comp === 5 ? 3 : 0], [0xc, chunk], [0x94, 0x30], [0x98, 0x124, 1], [0xb4, 1], [0xb8, ro, 1], [0xc0, raws.length], [0xc4, groups.length], [0xc8, go, 1], [0xd0, gt.length]);
  disc.copy(d, 0x10, 0, 0x80); sha(Buffer.alloc(0)).copy(d, 0xa0);
  const h = be(0x48, [0, 0x52565a01], [4, 0x01000000], [8, 0x00030000], [0xc, 0xdc], [0x24, SIZE, 1], [0x2c, at, 1]); sha(d).copy(h, 0x10); sha(h.subarray(0, 0x34)).copy(h, 0x34);
  h.copy(out[0]); d.copy(out[0], 0x48); return { file: Buffer.concat(out), packedN };
}
// ---- readers ----
writeFileSync(dir + 'ppc_rt.h', RT_H);
writeFileSync(dir + 'read.c', `#include "runtime.h"
#include <stdlib.h>
uint8_t *ppc_mem;
int main(int c, char **v) { char e[200]; Disc *d = disc_open(v[1], e, 200); if (!d) { fprintf(stderr, "%s\\n", e); return 1; }
  FILE *q = fopen(v[2], "rb"), *o = fopen(v[3], "wb"); uint32_t r[2]; while (fread(r, 4, 2, q) == 2) { uint8_t *b = malloc(r[1] + 1); memset(b, 0xaa, r[1]); disc_read(d, r[0], r[1], b); fwrite(b, 1, r[1], o); free(b); } return fclose(o); }`);
const inc = ['-I' + dir, '-I' + root + 'native'], N = (f) => root + 'native/' + f;
execFileSync(CC, [...CCA, '-O2', '-w', '-c', '-o', dir + 'zstd.o', N('third_party/zstddeclib.c')], { stdio: 'inherit' });
execFileSync(CC, [...CCA, '-O1', '-g', '-w', '-fsanitize=address,undefined', '-fno-sanitize-recover=undefined', ...inc, '-o', dir + 'read', dir + 'read.c', N('disc.c'), N('rvz.c'), dir + 'zstd.o'], { stdio: 'inherit' });
const env = { ...process.env, ASAN_OPTIONS: 'detect_leaks=0' };
const ranges = [[0, SIZE], [0, 0x40], [0x70, 0x20], [SIZE - 5, 20], [SIZE + 100, 50]]; for (let k = 0; k < 400; k++) { const o = rnd(SIZE); ranges.push([o, rnd(k % 8 ? 0x900 : 0x50000)]); }
writeFileSync(dir + 'q.bin', Buffer.from(new Uint32Array(ranges.flat()).buffer));
const want = (o, n) => { const b = Buffer.alloc(n); if (o < SIZE) disc.copy(b, 0, o, Math.min(SIZE, o + n)); return b; }, all = Buffer.concat(ranges.map(([o, n]) => want(o, n)));
async function check(name, path) {
  execFileSync(dir + 'read', [path, dir + 'q.bin', dir + 'o.bin'], { stdio: 'inherit', env });
  const got = readFileSync(dir + 'o.bin'); if (Buffer.compare(got, all)) { let k = 0; while (got[k] === all[k]) k++; fail(`${name}: rvz.c differs at byte ${k.toString(16)}`); }
  const img = openImage(path); for (const [o, n] of ranges.slice(0, 200)) if (Buffer.compare(Buffer.from(await img.slice(o, o + n)), want(o, n))) fail(`${name}: gcdisc.mjs differs at ${o.toString(16)}+${n.toString(16)}`);
}
if (process.argv[2]) { await check('given file', process.argv[2]); console.log('given file matches'); process.exit(0); }
writeFileSync(dir + 'disc.iso', disc); let info = '';
for (const [chunk, comp] of [[0x20000, 5], [0x8000, 5], [0x200000, 5], [0x20000, 0]]) {
  const f = dir + `c${chunk.toString(16)}-${comp}.rvz`, { file, packedN } = encode(chunk, comp); writeFileSync(f, file); await check(f, f); info += ` ${(file.length / 1024) | 0}K/${packedN}`;
  if (process.env.NOD) { execFileSync(process.env.NOD, ['convert', f, dir + 'nod.iso'], { stdio: 'ignore' }); if (Buffer.compare(readFileSync(dir + 'nod.iso'), disc)) fail('nod reads our file differently'); info += ' nod-ok'; }
}
// damaged files: an error or zeros, never a crash
const good = readFileSync(dir + 'c20000-5.rvz'); let refused = 0;
for (let k = 0; k < 60; k++) { const b = Buffer.from(good); for (let j = 0; j < 4; j++) b[k < 30 ? 4 + rnd(0x120) : b.length - 1 - rnd(300)] = R(); writeFileSync(dir + 'bad.rvz', k % 10 ? b : b.subarray(0, rnd(b.length)));
  const r = spawnSync(dir + 'read', [dir + 'bad.rvz', dir + 'q.bin', dir + 'o2.bin'], { env, encoding: 'utf8' }); if (r.status === 1 && !/Sanitizer|runtime error/.test(r.stderr)) refused++; else if (r.status !== 0) fail(`damaged file ${k}: ${r.stderr.slice(0, 600)}`); }
console.log(`rvz reading OK (${SIZE >> 10}K disc, file size/packed groups:${info}; 60 damaged files handled, ${refused} refused)`);
// ---- pipeline ----
const rels = await discRels(openImage(dir + 'c20000-5.rvz')); if ([...rels.keys()].sort().join() !== 'd_a_arc,d_a_loose' || Buffer.compare(rels.get('d_a_arc'), rel(9))) fail('RELs ' + [...rels.keys()]);
for (const n of rels.keys()) { mkdirSync(dir + 'cfg/rels/' + n, { recursive: true }); writeFileSync(dir + `cfg/rels/${n}/symbols.txt`, 'f = .text:0x00000000; // type:function size:0x8\n'); }
writeFileSync(dir + 'cfg/symbols.txt', 'main = .text:0x80003100; // type:function size:0x20\n');
execFileSync('node', [root + 'tools/native-gen.mjs', dir + 'c20000-5.rvz', dir + 'gen', '--config', dir + 'cfg']);
for (const f of ['dol_000.c', 'rel_d_a_arc.c', 'rel_d_a_loose.c', 'rels_table.c']) if (!existsSync(dir + 'gen/' + f)) fail('missing ' + f);
execFileSync(CC, [...CCA, '-O1', '-w', '-I' + dir + 'gen', '-I' + root + 'native', '-o', dir + 'game', ...['dol_000.c', 'dol_table.c', 'dol_vm.c', 'rel_d_a_arc.c', 'rel_d_a_loose.c', 'rels_table.c'].map((f) => dir + 'gen/' + f), ...['main.c', 'runtime.c', 'interp.c', 'fiber.c', 'hw.c', 'card.c', 'zelda_ucode.c', 'ax_ucode.c', 'gx.c', 'gxa.c', 'disc.c', 'heroes.c', 'rvz.c'].map(N), dir + 'zstd.o', '-lm'], { stdio: 'inherit' });
const g = spawnSync([...RUN, dir + 'game'][0], [...RUN, dir + 'game'].slice(1).concat([dir + 'c20000-5.rvz', '--seconds', '2', '--virtual']), { encoding: 'utf8', timeout: 20000 });
if (g.status !== 0 || !/stopped: guest entry function returned/.test(g.stderr)) fail('boot from rvz: ' + g.stderr);
console.log('rvz pipeline OK (.rvz -> C for main.dol + 2 RELs -> compiled -> booted from the .rvz)');
