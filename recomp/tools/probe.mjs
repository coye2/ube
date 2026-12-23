// Finds its way around a game's code without a function list. Runs on the PC that has the disc; prints short findings only.
// usage: node tools/probe.mjs <disc> <questions.txt>
// questions, one a line:  classes            functions that are given a name (class registration, resources), with the names
//                         names <regex>      the same, every call whose name matches, with all its known arguments
//                         strings <regex>    text in the data, and the functions that use it
//                         fn <addr> [n]      what a function does, at most n lines (C from recomp-c)
//                         calls <addr>       who calls it, and with which known arguments
//                         refs <addr> [len]  functions that use an address in this range
//                         data <addr> [n]    n words, with what they point at
//                         field <off> [op]   functions that store (or load) at this offset, most frequent first
import { readFileSync } from 'node:fs'; import { openImage, discFile } from './gcdisc.mjs'; import { extractDol } from '../src/disc.js'; import { parseDol, decode } from '../src/ppc.js'; import { emitC } from '../src/recomp-c.js'; import { vmBase, guessFunctions } from './native-gen.mjs';
const [src, ask] = process.argv.slice(2), img = openImage(src); let { dol, id } = await extractDol(img.slice, img.size);
const vm = await discFile(img, 'vmtext.bin').catch(() => null), info = parseDol(dol);
if (vm) { const base = vmBase(dol, vm).base, both = new Uint8Array(dol.length + vm.length); both.set(dol); both.set(vm, dol.length); info.sections.push({ text: true, off: dol.length, addr: base, size: vm.length & ~3 }); dol = both; }
const dv = new DataView(dol.buffer, dol.byteOffset, dol.byteLength), text = info.sections.filter((s) => s.text), hx = (a) => (a >>> 0).toString(16);
const sect = (a) => info.sections.find((s) => a >= s.addr && a < s.addr + s.size), word = (a) => { const s = sect(a); return s && a + 4 <= s.addr + s.size ? dv.getUint32(s.off + a - s.addr) : 0; }, inText = (a) => !!sect(a)?.text;
const str = (a, max = 60) => { const s = sect(a); if (!s || s.text) return null; let o = ''; for (let k = s.off + a - s.addr; k < s.off + s.size && o.length < max; k++) { const c = dol[k]; if (!c) return o.length > 1 ? o : null; if (c < 32 || c > 126) return null; o += String.fromCharCode(c); } return null; };
const fns = new Set([info.entry >>> 0]); for (const s of text) for (let k = 0; k + 4 <= s.size; k += 4) { const w = dv.getUint32(s.off + k); if ((w >>> 26) === 18 && (w & 3) === 1) { const t = (s.addr + k + ((w & 0x3fffffc) << 6 >> 6)) >>> 0; if (inText(t)) fns.add(t); } } for (const a of guessFunctions(info, dv, text)) fns.add(a >>> 0);
const list = [...fns].sort((a, b) => a - b), end = (k) => Math.min(list[k + 1] ?? Infinity, (() => { const s = sect(list[k]); return s.addr + s.size; })());
const home = (a) => { let lo = 0, hi = list.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (list[m] <= a) lo = m; else hi = m - 1; } return list[lo]; };
let sda = [0, 0]; for (const s of text) for (let k = 0; k + 8 <= Math.min(s.size, 0x4000); k += 4) { const w = dv.getUint32(s.off + k), x = dv.getUint32(s.off + k + 4); for (const [n, r] of [[0, 13], [1, 2]]) if (!sda[n] && (w >>> 16) === (0x3c00 | r << 5) && ((x >>> 16) === (0x6000 | r << 5 | r) || (x >>> 16) === (0x3800 | r << 5 | r))) sda[n] = ((w & 0xffff) << 16) + ((x >>> 26) === 24 ? x & 0xffff : (x & 0xffff) << 16 >> 16) >>> 0; }
// one pass over every function with the constants it builds: calls with known arguments, addresses used, fields touched
const calls = [], uses = new Map(), use = (a, f) => { if (a >= 0x80003000 && a < 0x81800000 || (a >>> 24) === 0x7f) { let s = uses.get(a); if (!s) uses.set(a, s = new Set()); s.add(f); } }, stores = new Map(), loads = new Map(), tally = (m, k, f) => { let s = m.get(k); if (!s) m.set(k, s = new Map()); s.set(f, (s.get(f) ?? 0) + 1); };
const LD = new Set(['lwz', 'lbz', 'lhz', 'lha', 'lfs', 'lfd', 'lwzu', 'lbzu', 'lhzu']), ST = new Set(['stw', 'stb', 'sth', 'stfs', 'stfd', 'stwu', 'stbu', 'sthu']);
for (let n = 0; n < list.length; n++) { const f = list[n], e = end(n); let r = new Array(32).fill(null); r[13] = sda[0] || null; r[2] = sda[1] || null;
  for (let a = f; a < e; a += 4) { const i = decode(word(a), a), op = i.op; if (!op) continue;
    if (op === 'addis') r[i.d] = i.a ? (r[i.a] === null ? null : (r[i.a] + (i.simm << 16)) >>> 0) : (i.simm << 16) >>> 0;
    else if (op === 'addi') { r[i.d] = i.a ? (r[i.a] === null ? null : (r[i.a] + i.simm) >>> 0) : i.simm >>> 0; if (r[i.d] !== null && i.a) use(r[i.d], f); }
    else if (op === 'ori') { r[i.a] = r[i.d] === null ? null : (r[i.d] | i.uimm) >>> 0; if (r[i.a] !== null) use(r[i.a], f); }
    else if (op === 'or' && i.d === i.b) r[i.a] = r[i.d];
    else if (LD.has(op) || ST.has(op)) { if (i.a && r[i.a] !== null) use((r[i.a] + i.simm) >>> 0, f); else if (i.a > 2 && i.a !== 13) tally(ST.has(op) ? stores : loads, i.simm, f); if (LD.has(op) && !op.startsWith('lf')) r[i.d] = null; }
    else if ((op === 'b' || op === 'bc') && i.lk) { const t = (a + (op === 'b' ? i.li : i.bd)) >>> 0; calls.push({ f, at: a, t, r: r.slice(3, 11) }); for (const k of [0, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) r[k] = null; }
    else if ((op === 'bcctr' || op === 'bclr') && i.lk) for (const k of [0, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) r[k] = null;
    else if (op === 'lmw') for (let k = i.d; k < 32; k++) r[k] = null;
    else if (/^(b|bc|bclr|bcctr|cmp|cmpl|cmpi|cmpli|stw|st|dcb|sync|f|ps|mt|cr|isync)/.test(op)) { /* no result in a register */ }
    else { r[i.d] = null; r[i.a] = null; } } }
const arg = (v) => (v === null ? '?' : str(v) !== null ? JSON.stringify(str(v)) : hx(v)), row = (c) => `${hx(c.at)} in ${hx(c.f)} -> ${hx(c.t)}(${c.r.slice(0, 1 + c.r.reduce((m, v, k) => (v !== null ? k : m), -1)).map(arg).join(', ')})`;
const NAME = /^[A-Z][A-Za-z0-9_:<>]{2,48}$/, out = (t) => console.log(t), cap = (l, n) => { l.slice(0, n).forEach((x) => out('  ' + x)); if (l.length > n) out(`  ... ${l.length - n} more`); };
out(`${id}: ${list.length} functions, r13 ${hx(sda[0])} r2 ${hx(sda[1])}, ${calls.length} calls, ${uses.size} addresses used`);
for (const line of readFileSync(ask, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l !== 'only')) {
  const [cmd, a1, a2] = line.split(/\s+/), rest = line.slice(cmd.length).trim(), at = parseInt(a1, 16) >>> 0; out(`\n== ${line}`);
  try {
    if (cmd === 'classes') { const by = new Map(); for (const c of calls) c.r.forEach((v, k) => { const s = v !== null && str(v); if (s && NAME.test(s)) { const key = hx(c.t) + ' r' + (k + 3); let m = by.get(key); if (!m) by.set(key, m = new Set()); m.add(s); } });
      cap([...by].filter(([, m]) => m.size > 7).sort((a, b) => b[1].size - a[1].size).slice(0, 14).map(([k, m]) => `${k}: ${m.size} names: ${[...m].slice(0, 400).join(' ').slice(0, 9000)}`), 14); }
    else if (cmd === 'names') { const re = new RegExp(rest, 'i'); cap(calls.filter((c) => c.r.some((v) => v !== null && re.test(str(v) ?? ''))).map(row), 120); }
    else if (cmd === 'strings') { const re = new RegExp(rest, 'i'), l = []; for (const s of info.sections) if (!s.text) for (let k = 0; k < s.size; k++) if ((!k || !dol[s.off + k - 1]) && dol[s.off + k] > 31) { const t = str(s.addr + k, 120); if (t && t.length > 3 && re.test(t)) l.push(`${hx(s.addr + k)} ${JSON.stringify(t)} ${[...(uses.get(s.addr + k) ?? [])].slice(0, 6).map(hx).join(' ')}`); } cap(l, 260); }
    else if (cmd === 'fn') { const f = home(at), n = list.indexOf(f), c = emitC([f], word, { inText, externs: fns, unimpl: new Map() }).code, body = c.slice(c.indexOf(`void f_${hx(f).padStart(8, '0')}(CPU *c) {`)).split('\n'); out(`  ${hx(f)}, ${(end(n) - f) / 4} instructions`); cap(body, +(a2 ?? 80)); }
    else if (cmd === 'calls') cap(calls.filter((c) => c.t === at).map(row), 60);
    else if (cmd === 'refs') { const n = parseInt(a2 ?? '1', 16), l = []; for (const [a, s] of uses) if (a >= at && a < at + n) l.push(`${hx(a)}: ${[...s].slice(0, 24).map(hx).join(' ')}`); cap(l.sort(), 80); }
    else if (cmd === 'data') { const l = []; for (let k = 0; k < +(a2 ?? 16); k++) { const v = word(at + 4 * k), s = str(v); l.push(`+${hx(4 * k)} ${hx(v)}${s ? ' ' + JSON.stringify(s) : inText(v) ? ' code' : ''}`); } cap(l, 200); }
    else if (cmd === 'field') { const m = (a2 === 'load' ? loads : stores).get(parseInt(a1, 16)) ?? new Map(); cap([...m].sort((a, b) => b[1] - a[1]).map(([f, n]) => `${hx(f)} x${n}`), 40); }
    else out('  ? unknown question');
  } catch (e) { out('  failed: ' + e.message); }
}
