// Generate the C sources of a native build from a game's main.dol: split into files for parallel compiles,
// plus the function table the runtime (native/) looks indirect calls up in.
// usage: node tools/native-gen.mjs <disc.rvz | .iso | .ciso | main.dol> <out dir> [--config <tww>/config/GZLE01]
// With --config (the decomp's symbols) the disc's REL modules are extracted and generated too (tools/rel-c.mjs).
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { emitC, RT_H, fname } from '../src/recomp-c.js';
import { Recompiler } from '../src/recomp.js';
import { parseDol } from '../src/ppc.js';
import { extractDol } from '../src/disc.js';
import { openImage, discRels, discFiles, discFile } from './gcdisc.mjs';

// Function entries of a game without a function list. Over-splitting is harmless (a function that runs into the next one goes on there);
// a missed entry runs in the slow interpreter. Found: (1) prologues after the end of the previous function, (2) addresses in the data
// sections and (3) addresses built by lis + addi/ori that start a function: a prologue, or code right after a return.
export function guessFunctions(info, dv, text) {
  const words = text.map((s) => [s.addr >>> 0, (s.addr + s.size) >>> 0, s.off]), at = (a) => { for (const [lo, hi, off] of words) if (a >= lo && a + 4 <= hi) return dv.getUint32(off + a - lo); return -1; };
  const prologue = (a) => { const w = at(a); return w >= 0 && ((w >>> 16) === 0x9421 || w === 0x7c0802a6); };                       // stwu r1,-n(r1) | mflr r0
  const ended = (a, any) => { let p = a - 4, w = at(p); while (w === 0) w = at(p -= 4); return w < 0 || w === 0x4e800020 || w === 0x4c000064 || (any && (w === 0x4e800420 || ((w >>> 26) === 18 && !(w & 1)))); };   // blr, rfi | bctr, b
  const out = new Set(), pointed = (v) => { if (!(v & 3) && at(v) > 0 && (prologue(v) ? ended(v, true) : ended(v, false))) out.add(v); };
  for (const [lo, hi] of words) for (let a = lo; a < hi; a += 4) {
    if (prologue(a) && ended(a, true)) out.add(a);
    const w = at(a); if ((w >>> 26) !== 15 || (w >>> 16 & 31)) continue;                                                            // lis rD,hi
    const r = w >>> 21 & 31, top = (w & 0xffff) << 16;
    for (let k = 1; k <= 12; k++) { const x = at(a + 4 * k), op = x >>> 26, src = op === 14 ? x >>> 16 & 31 : x >>> 21 & 31; if (x < 0) break;
      if ((op === 14 || op === 24) && src === r) pointed((op === 14 ? top + ((x & 0xffff) << 16 >> 16) : top | (x & 0xffff)) >>> 0);
      else if (op === 15 && (x >>> 21 & 31) === r) break; }
  }
  for (const s of info.sections) if (!s.text) for (let k = 0; k + 4 <= s.size; k += 4) pointed(dv.getUint32(s.off + k));
  return out;
}

// vmtext.bin: a game's code beyond main.dol, run at virtual addresses (the SDK's VM library pages it in from ARAM). Nothing on the disc
// says where, so every page is tried: at the right one, its calls out into main.dol land on function starts.
export function vmBase(dol, vm) {
  const info = parseDol(dol), dv = new DataView(dol.buffer, dol.byteOffset, dol.byteLength), v = new DataView(vm.buffer, vm.byteOffset, vm.byteLength), starts = new Set(), out = [];
  for (const s of info.sections) if (s.text) for (let k = 0; k + 4 <= s.size; k += 4) { const w = dv.getUint32(s.off + k), p = k ? dv.getUint32(s.off + k - 4) : 0x4e800020; if ((w >>> 16) === 0x9421 || w === 0x7c0802a6 || (w && p === 0x4e800020)) starts.add(s.addr + k); }
  for (let k = 0; k + 4 <= vm.byteLength; k += 4) { const w = v.getUint32(k); if ((w >>> 26) !== 18 || (w & 3) !== 1) continue; const t = k + ((w & 0x3fffffc) << 6 >> 6); if (t < 0 || t >= vm.byteLength) out.push(t); }
  let best = { base: 0, hits: -1 }; for (let base = 0x7e000000; base < 0x80000000; base += 0x1000) { let hits = 0; for (const t of out) if (starts.has(base + t)) hits++; if (hits > best.hits) best = { base, hits }; }
  return { ...best, calls: out.length };
}

// Functions of a game that the runtime steps into. Checked against the code first: `call` must be a call to `fn`, or the hook is left out.
// Volcano Island: TRenderContext::SetProjectionParams(this, {centre x, y, scale x, y, near, far}), called for every camera; what is off
// screen is worked out from the same numbers.
// Entity manager: create(this, class name), called for every object of a level (native/heroes.c).
const HOOKS = { GU6E78: [{ call: 0x7f17bad4, fn: 0x7f17e114, wrap: 'toshi_projection' }, { call: 0x7f0c75f4, fn: 0x7f0c521c, wrap: 'magma_create' }, { call: 0x7f0c5804, fn: 0x7f176a30, wrap: 'magma_alloc' }] };

export function generate({ dol, vm = null, base = 0x7f000000, out, symbols = null, extra = [], fileInsns = 12000, id = '' }) {
  mkdirSync(out, { recursive: true });
  const info = parseDol(dol); if (vm) { const both = new Uint8Array(dol.length + vm.length); both.set(dol); both.set(vm, dol.length); info.sections.push({ text: true, off: dol.length, addr: base, size: vm.length & ~3 }); dol = both; }
  const dv = new DataView(dol.buffer, dol.byteOffset, dol.byteLength), text = info.sections.filter((s) => s.text);
  const inText = (a) => text.some((s) => a >= s.addr && a < s.addr + s.size);
  const read = (a) => { for (const s of text) if (a >= s.addr && a + 4 <= s.addr + s.size) return dv.getUint32(s.off + a - s.addr); return 0; };
  // functions: the decomp's symbols when given, plus every `bl` target; anything missed runs in the interpreter
  const fns = new Set([info.entry, ...extra].map((a) => a >>> 0));
  if (symbols) for (const l of symbols.split('\n')) { const m = l.match(/^(\S+) = \.(?:text|init):0x([0-9A-F]{8}); \/\/ type:(function|label)/i); if (m && (m[3] === 'function' || /^_(save|rest)[gf]pr_\d+$/.test(m[1]))) fns.add(parseInt(m[2], 16)); }   // labels: the register save/restore helpers are entered in the middle
  { const rc = new Recompiler(read, inText); rc.scanCalls(text.map((s) => [s.addr, s.addr + s.size])); for (const e of rc.entries) if (inText(e)) fns.add(e >>> 0); }
  if (!symbols) for (const a of guessFunctions(info, dv, text)) fns.add(a);
  // data words that point at code are switch case labels (when they fall inside a function)
  const labels = new Set();
  for (const s of info.sections) if (!s.text) for (let k = 0; k + 4 <= s.size; k += 4) { const v = dv.getUint32(s.off + k); if (!(v & 3) && inText(v) && !fns.has(v)) labels.add(v); }
  const object = (n) => symbols?.match(new RegExp(`^${n} = \\.\\w+:0x([0-9A-F]{8});`, 'm'))?.[1] ?? '0';
  const list = [...fns].sort((a, b) => a - b), unimpl = new Map(), files = [];
  let count = 0, hooked = false;
  const project = object('mDoLib_project__FP3VecP3Vec') !== '0' ? fname(parseInt(object('mDoLib_project__FP3VecP3Vec'), 16)) : null;   // its results for flat drawing are adjusted in widescreen
  const hooks = (HOOKS[id] ?? []).filter((h) => { const w = read(h.call); return (w >>> 26) === 18 && (w & 3) === 1 && ((h.call + ((w & 0x3fffffc) << 6 >> 6)) >>> 0) === h.fn && fns.has(h.fn); }).map((h) => ({ ...h, name: fname(h.fn) }));
  const range = (n) => { const m = symbols?.match(new RegExp(`^${n} = \\.text:0x([0-9A-F]{8}); // type:function size:0x([0-9A-F]+)`, 'm')); return m ? `{0x${m[1]}u,0x${m[2]}u},` : ''; };
  const sizeOf = (k) => ((list[k + 1] ?? list[k] + 4) - list[k]) / 4;
  for (let k = 0; k < list.length;) {
    let n = 0; const part = [];
    while (k < list.length && (!part.length || n + sizeOf(k) <= fileInsns)) { n += Math.min(sizeOf(k), 1e5); part.push(list[k++]); }
    const r = emitC(part, read, { unimpl, inText, externs: fns, labels }), f = `dol_${String(files.length).padStart(3, '0')}.c`;
    if (project && r.code.includes(`void ${project}(CPU *c) {`)) { r.code = r.code.replace(`void ${project}(CPU *c) {`, `void ${project}_game(CPU *c) {`); hooked = true; }
    for (const hook of hooks) if (r.code.includes(`void ${hook.name}(CPU *c) {`)) r.code = r.code.replace(`void ${hook.name}(CPU *c) {`, `void ${hook.name}_game(CPU *c) {`);
    writeFileSync(join(out, f), r.code); files.push(f); count += r.count;
  }
  writeFileSync(join(out, 'dol_entries.txt'), list.map((e) => `f = .text:0x${e.toString(16).padStart(8, '0')}; // type:function`).join('\n') + '\n');   // for tools/rel-c.mjs
  writeFileSync(join(out, 'ppc_rt.h'), vm ? RT_H.replace('#pragma once', '#pragma once\n#define PPC_VM 1') : RT_H);
  { const w = []; if (vm) for (let k = 0; k + 4 <= vm.length; k += 4) w.push('0x' + dv.getUint32(dol.length - vm.length + k).toString(16) + (k % 64 === 60 ? '\n' : ''));
    writeFileSync(join(out, 'dol_vm.c'), `#include "runtime.h"\nconst uint32_t ppc_vm_base = 0x${base.toString(16)}u, ppc_vm_size = ${4 * w.length}u;\nconst uint32_t ppc_vm_words[] = {${w.join(',') || 0}};\n`); }
  writeFileSync(join(out, 'dol_table.c'), `#include "runtime.h"\n${list.map((e) => `void ${fname(e)}(CPU *c);`).join('\n')}\nconst DolFn ppc_dol_fns[] = {\n${list.map((e) => `{0x${e.toString(16)}u,${fname(e)}},`).join('\n')}\n};\nconst int ppc_dol_fn_count = ${list.length};\nconst uint32_t ppc_hook_write = 0x${symbols?.match(/^__FileWrite = \.text:0x([0-9A-F]{8});/m)?.[1] ?? '0'}u;\nconst uint32_t ppc_game_info = 0x${object('g_dComIfG_gameInfo')}u, ppc_button_white = 0x${object('fopMsgM_buttonW')}u, ppc_hook_opening = 0x${object('dScnOpen_Execute__FP10dScnOpen_c')}u, ppc_game_hio = 0x${object('g_HIO')}u, ppc_menu_flag = 0x${object('dMenu_menuFlag')}u;\nconst uint32_t ppc_flat_callers[][2] = {${['dMeter_zakoEnemyMove__FP15sub_meter_class', 'dMeter_flyGaugeMove__FP15sub_meter_classUcss', 'dMsg_ScreenDataValueInitTalk__FP13sub_msg_class', 'dMsg_mesgOutPos__FP13sub_msg_class', 'melodyShow__12dMetronome_cFv'].map(range).join('')}{0,0}};
const uint32_t ppc_hud_draws[] = {${['draw__16dDlst_2DMETER1_cFv', 'draw__16dDlst_2DMETER2_cFv', 'draw__11dMap_2DSQ_cFv', 'draw__18dMap_2DMtMapSpcl_cFv', 'draw__12dMap_2DTri_cFv', 'draw__14dMap_2DPoint_cFv', 'draw__11dMap_2DT2_cFv', 'draw__11dDlst_2DT_cFv', 'draw__12dDlst_2DT2_cFv'].map((n) => `0x${object(n)}u,`).join('')}0xffffffffu};
${hooked ? `void ${project}_game(CPU *c); void ${project}(CPU *c) { ww_project(c, ${project}_game); }` : ''}\n${hooks.map((hook) => `void ${hook.name}_game(CPU *c); void ${hook.name}(CPU *c) { ${hook.wrap}(c, ${hook.name}_game); }\n`).join('')}const int ppc_camera_hook = ${hooks.some((h) => h.wrap === 'toshi_projection') ? 1 : 0};\nconst char ppc_game_id[8] = "${id.replace(/[^A-Z0-9]/g, '')}";\n`);
  if (!existsSync(join(out, 'rels_table.c'))) writeFileSync(join(out, 'rels_table.c'), '#include "runtime.h"\nconst RelModule ppc_rel_modules[1] = { { 0 } };\nconst int ppc_rel_module_count = 0;\n');
  return { files, functions: list.length, count, unimpl, labels: labels.size };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2), opt = (n) => { const k = args.indexOf(n); return k >= 0 ? args.splice(k, 2)[1] : null; };
  const config = opt('--config'), sym = opt('--symbols') ?? (config && join(config, 'symbols.txt')), [src, out] = args;
  if (!src || !out) { console.error('usage: node tools/native-gen.mjs <disc.rvz | .iso | .ciso | main.dol> <out dir> [--config <tww>/config/GZLE01]'); process.exit(2); }
  const img = openImage(src), { dol, id } = await extractDol(img.slice, img.size), t0 = Date.now();
  if (existsSync(out)) for (const f of readdirSync(out)) if (/^(dol_\w+|rel_.*|rels_table)\.c$/.test(f)) rmSync(join(out, f));   // a previous run's files
  const vm = id && !config ? await discFile(img, 'vmtext.bin') : null; const at = vm && vmBase(dol, vm); if (vm) console.log(`vmtext.bin: ${vm.length} bytes at ${at.base.toString(16)}, ${at.hits} of its ${at.calls} calls into main.dol reach a function start`);
  const r = generate({ dol, vm, base: at?.base, out, id: id ?? '', symbols: sym && readFileSync(sym, 'utf8') });
  console.log(`${id ?? 'dol'}: ${r.functions} functions, ${r.count} insns, ${r.files.length} files, ${Date.now() - t0} ms, unsupported ${[...r.unimpl].map(([o, c]) => `${o}:${c}`).join(' ') || 'none'}`);
  if (id && !config) {                                 // a new game: what is on the disc, by kind (names of code files only)
    const kinds = new Map(); for (const f of await discFiles(img)) { const e = /\.([^./]+)$/.exec(f.path)?.[1].toLowerCase() ?? '-', k = kinds.get(e) ?? [0, 0]; k[0]++; k[1] += f.size; kinds.set(e, k); if (/^(rel|dol|elf|dsp|bin|map|str)$/.test(e) && k[0] <= 12) console.log(`  ${f.path} ${f.size}`); }
    console.log('on the disc: ' + [...kinds].sort((a, b) => b[1][1] - a[1][1]).slice(0, 40).map(([e, [n, b]]) => `${e} x${n} ${(b / 1e6).toFixed(1)} MB`).join(', '));
  }
  if (id && config) {                                  // RELs, straight from the disc
    const rels = await discRels(img), dir = join(out, 'rels'); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
    for (const [n, b] of rels) writeFileSync(join(dir, n + '.rel'), b);
    if (rels.size) execFileSync(process.execPath, [fileURLToPath(new URL('./rel-c.mjs', import.meta.url)), dir, config, join(out, 'dol_entries.txt'), out], { stdio: 'inherit' });
  }
}
