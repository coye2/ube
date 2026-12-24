// Compile the generated C (tools/native-gen.mjs) and the runtime into the game program: parallel, and only what changed.
// usage: node tools/native-build.mjs <gen dir> <build dir> [--cc "<compiler and target>"] [--jobs N] [--exe name]
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { availableParallelism } from 'node:os';
const args = process.argv.slice(2), opt = (n, d) => { const k = args.indexOf(n); return k >= 0 ? args.splice(k, 2)[1] : d; };
// a compiler path with spaces goes in as a JSON array: --cc '["C:\\my tools\\zig.exe","cc"]'
const ccArg = opt('--cc', process.env.CC ?? 'gcc'), [cc, ...cca] = ccArg.startsWith('[') ? JSON.parse(ccArg) : ccArg.split(' ');
const jobs = Math.max(1, +opt('--jobs', availableParallelism() - 1)), exe = opt('--exe', 'game'), [gen, out] = args;
if (!gen || !out) { console.error('usage: node tools/native-build.mjs <gen dir> <build dir> [--cc "zig cc -target x86_64-windows-gnu"]'); process.exit(2); }
const nat = fileURLToPath(new URL('../native/', import.meta.url)), obj = join(out, 'obj'); mkdirSync(obj, { recursive: true });
const hash = (...p) => { const h = createHash('sha1'); p.forEach((x) => h.update(x)); return h.digest('hex'); };
const gameHeads = [readFileSync(join(gen, 'ppc_rt.h'))];             // all that the big generated files include
const heads = [join(gen, 'ppc_rt.h'), join(gen, 'rels.h'), ...readdirSync(nat).filter((f) => f.endsWith('.h')).map((f) => join(nat, f))].filter((f) => existsSync(f)).map((f) => readFileSync(f));
// this PC's own processor: on Windows a tiny program is built and asked (the instructions of 2013 and later make the game's big-endian reads and writes one step)
const arch = []; if (process.platform === 'win32' || opt('--arch', '')) { const c = join(out, 'cpu.c'), x = join(out, 'cpu.exe'); writeFileSync(c, 'int main(void){__builtin_cpu_init();return __builtin_cpu_supports("avx2")&&__builtin_cpu_supports("bmi")&&__builtin_cpu_supports("bmi2")&&__builtin_cpu_supports("fma")?33:0;}');
  if (process.platform !== 'win32' || (spawnSync(cc, [...cca, '-w', c, '-o', x]).status === 0 && spawnSync(x).status === 33)) arch.push('-march=x86_64_v3'); }
const base = ['-w', '-ffp-contract=off', '-fno-sanitize=undefined', ...arch, '-I' + gen, '-I' + nat], ver = spawnSync(cc, [...cca, '--version'], { encoding: 'utf8' });
if (ver.status !== 0) { console.error(`compiler does not run: ${ccArg}\n${ver.error ?? ver.stderr}`); process.exit(1); }
const src = [...readdirSync(gen).filter((f) => /^(dol_\w+|rel_.*|rels_table)\.c$/.test(f)).map((f) => [join(gen, f), '-O2']),
  ...readdirSync(nat).filter((f) => f.endsWith('.c')).map((f) => [join(nat, f), '-O2']), [join(nat, 'third_party', 'zstddeclib.c'), '-O2']];
const work = [], objs = [];
for (const [f, O] of src) {
  const text = readFileSync(f), o = join(obj, basename(f, '.c') + '.o'), key = hash(ccArg, ver.stdout, O, 'O2', ...base.slice(0, 3), ...arch, ...(/^(dol_\d+|rel_.*)\.c$/.test(basename(f)) ? gameHeads : heads), text); objs.push(o);
  if (!(existsSync(o) && existsSync(o + '.key') && readFileSync(o + '.key', 'utf8') === key)) work.push({ f, O, o, key, size: text.length });
}
work.sort((a, b) => b.size - a.size);                       // big files first keeps all cores busy to the end
const t0 = Date.now(), total = work.length; let done = 0, next = 0; const failed = [];
await Promise.all(Array.from({ length: Math.min(jobs, total) }, async () => {
  while (next < total && failed.length < 5) {
    const w = work[next++]; rmSync(w.o + '.key', { force: true });
    const { code, err } = await new Promise((ok) => { const p = spawn(cc, [...cca, w.O, ...base, '-c', w.f, '-o', w.o], { stdio: ['ignore', 'ignore', 'pipe'] }); let err = ''; p.stderr.on('data', (d) => { if (err.length < 4000) err += d; }); p.on('error', (e) => ok({ code: -1, err: String(e) })); p.on('close', (code) => ok({ code, err })); });
    if (code) failed.push(`${basename(w.f)} (exit ${code}): ${err.slice(0, 1500)}`); else writeFileSync(w.o + '.key', w.key);
    if (++done % 25 === 0) console.log(`compiled ${done}/${total}, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  }
}));
if (failed.length) { console.error('compile failed:\n' + failed.join('\n')); process.exit(1); }
const win = /windows|mingw/.test(ccArg) || process.platform === 'win32', target = join(out, exe + (win ? '.exe' : '')), rsp = join(out, 'link.rsp');
if (win) { const icon = fileURLToPath(new URL('../native/prebuilt/windows-x64/magma.res', import.meta.url)), table = join(gen, 'dol_table.c'); if (existsSync(icon) && existsSync(table) && /ppc_game_id\[8\] = "GU6/.test(readFileSync(table, 'utf8'))) { objs.push(icon); cca.push('-Wl,--subsystem,windows'); } }   // Magma's icon; no console window
writeFileSync(rsp, objs.map((o) => `"${o.replace(/\\/g, '/')}"`).join('\n'));
const l = spawnSync(cc, [...cca, '-o', target, '@' + rsp, ...(win ? [] : ['-lm'])], { encoding: 'utf8' });
if (l.status !== 0) { console.error('link failed:\n' + (l.error ?? l.stderr).toString().slice(0, 4000)); process.exit(1); }
console.log(`built ${target}: ${total} of ${src.length} files compiled in ${((Date.now() - t0) / 1000).toFixed(0)} s with ${jobs} jobs`);
