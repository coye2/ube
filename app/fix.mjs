/* Ruffle's MovieClip.getURL(address, window, 'POST') sends the calling function's variables instead of the clip's, so a scene change would arrive empty.
   This adds a few old Flash instructions in front of a movie: getURL with a method gathers the clip's own variables and sends them with LoadVars. Nothing on disk is changed. */
import zlib from 'node:zlib';
const str = (s) => Buffer.concat([Buffer.from([0]), Buffer.from(s + '\0', 'latin1')]), int = (n) => { const b = Buffer.alloc(5); b[0] = 7; b.writeInt32LE(n, 1); return b; }, u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n & 0xffff); return b; };
const op = (c, a) => a ? Buffer.concat([Buffer.from([c]), u16(a.length), a]) : Buffer.from([c]), REG = Buffer.from([4, 0]), NULL = Buffer.from([2]), UNDEF = Buffer.from([3]);
const push = (...v) => op(0x96, Buffer.concat(v.map((x) => Buffer.isBuffer(x) ? x : typeof x === 'number' ? int(x) : str(x)))), get = (n) => Buffer.concat([push(n), op(0x1c)]), jump = (c, by) => op(c, u16(by)), all = (...l) => Buffer.concat(l);
const NEW = op(0x40), LOCAL = op(0x3c), GETM = op(0x4e), SETM = op(0x4f), CALLM = op(0x52), CALLF = op(0x3d), POP = op(0x17), NOT = op(0x12), EQ = op(0x49), EACH = op(0x55), KEEP = op(0x87, Buffer.from([0]));
function code() {
  const step = all(get('l'), push(REG), get('this'), push(REG), GETM, SETM), test = all(KEEP, push(NULL), EQ), loop = all(test, jump(0x9d, step.length + 5), step, jump(0x99, -(test.length + 5 + step.length + 5)));
  const send = all(push('l', 0, 'LoadVars'), NEW, LOCAL, get('this'), EACH, loop, get('m'), get('t'), get('u'), push(3), get('l'), push('send'), CALLM, POP, push(UNDEF), op(0x3e));
  const plain = all(get('t'), get('u'), push(2), get('this'), push('popGetURL'), CALLM, POP), body = all(get('m'), NOT, jump(0x9d, send.length), send, plain);
  const fn = all(op(0x9b, all(Buffer.from('\0'), u16(3), Buffer.from('u\0t\0m\0'), u16(body.length))), body), proto = all(get('MovieClip'), push('prototype'), GETM);
  return all(proto, push('popGetURL'), proto, push('getURL'), GETM, SETM, proto, push('getURL'), fn, SETM, push(1, 'popGetURL,getURL'), proto, push(3, 'ASSetPropFlags'), CALLF, POP, Buffer.from([0]));
}
export function fixMovie(b) {
  const d = b[0] === 0x43 ? zlib.inflateSync(b.subarray(8)) : b.subarray(8); let at = Math.ceil((5 + 4 * (d[0] >> 3)) / 8) + 4; const h = d.readUInt16LE(at); if (h >> 6 === 69) at += 2 + (h & 63);
  const c = code(), t = Buffer.alloc(6); t.writeUInt16LE(12 << 6 | 63); t.writeUInt32LE(c.length, 2); const body = all(d.subarray(0, at), t, c, d.subarray(at)), head = Buffer.from(b.subarray(0, 8)); head[0] = 0x46; head.writeUInt32LE(body.length + 8, 4); return all(head, body);
}

/* Old Flash marked nearly every see-through shape as a "layer". Ruffle draws each layer into a picture as large as the whole scene, hundreds at once: gigabytes.
   For a single shape, or one that is not see-through, a layer looks the same as none, so there the mark is taken off. Real groups keep it. */
const tag = (d, p) => { const h = d.readUInt16LE(p); let l = h & 63, at = p + 2; if (l === 63) { l = d.readUInt32LE(at); at += 4; } return { c: h >> 6, s: at, e: at + l }; };
function bits(d, p) { let at = p * 8; return { u(n) { let v = 0; for (; n--; at++) v = v * 2 + (d[at >> 3] >> (7 - (at & 7)) & 1); return v; }, s(n) { const v = this.u(n); return n && v >= 2 ** (n - 1) ? v - 2 ** n : v; }, end: () => Math.ceil(at / 8) }; }
export function calmLayers(b) {
  if (b.length < 9 || !/^[CF]WS$/.test(b.toString('latin1', 0, 3))) return b; const d = Buffer.from(b[0] === 0x43 ? zlib.inflateSync(b.subarray(8)) : b.subarray(8)), start = Math.ceil((5 + 4 * (d[0] >> 3)) / 8) + 4, shapes = new Set(), sprites = new Map(), placed = []; let n = 0;
  const walk = (p, end) => { while (p < end) { const t = tag(d, p); if ([2, 22, 32, 46, 83, 84].includes(t.c)) shapes.add(d.readUInt16LE(t.s)); if (t.c === 39) { sprites.set(d.readUInt16LE(t.s), [t.s + 4, t.e]); walk(t.s + 4, t.e); } if (t.c === 70 && d[t.s + 1] & 2) placed.push(t.s); p = t.e; } }; walk(start, d.length); if (!placed.length) return b;
  const known = new Map(), single = (id, deep = 0) => {                          /* one shape, still, however often wrapped */
    if (shapes.has(id)) return true; if (!sprites.has(id) || deep > 12) return false; if (known.has(id)) return known.get(id); let [p, end] = sprites.get(id), ids = [], ok = true;
    while (p < end && ok) { const t = tag(d, p); if (t.c === 4) ok = false; if (t.c === 26 || t.c === 70) { const f = d[t.s]; if (f & 1 || !(f & 2) || (t.c === 70 && d[t.s + 1] & 1)) ok = false; else ids.push(d.readUInt16LE(t.s + (t.c === 70 ? 4 : 3))); } p = t.e; } ok = ok && ids.length === 1 && single(ids[0], deep + 1); known.set(id, ok); return ok; };
  for (const s of placed) {
    const f = d[s], g = d[s + 1]; if (g & 1 || g & 8) continue; let p = s + 4, id = -1, clear = false; if (f & 2) { id = d.readUInt16LE(p); p += 2; }
    if (f & 4) { const r = bits(d, p); for (let k = 0; k < 2; k++) if (r.u(1)) { const w = r.u(5); r.u(w); r.u(w); } const w = r.u(5); r.u(w); r.u(w); p = r.end(); }
    if (f & 8) { const r = bits(d, p), add = r.u(1), mul = r.u(1), w = r.u(4); let v; if (mul) { for (let k = 0; k < 4; k++) v = r.s(w); if (v !== 256) clear = true; } if (add) { for (let k = 0; k < 4; k++) v = r.s(w); if (v) clear = true; } p = r.end(); }
    if (f & 16) p += 2; if (f & 32) p = d.indexOf(0, p) + 1; if (f & 64) p += 2; if (d[p] === 2 && (!clear || (id >= 0 && !(f & 1) && single(id)))) { d[p] = 0; n++; }
  }
  if (!n) return b; const head = Buffer.from(b.subarray(0, 8)); head[0] = 0x46; return all(head, d);
}
