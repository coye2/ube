/* Corrections made to the old movies while they are handed out; the stored islands are never changed. Used by the PC's server (server.mjs) and the phone's service worker (sw.js).
   Everything works on a movie's inside (after its first 8 bytes, unpacked) as a Uint8Array and returns the new inside, or null when nothing changed. */
globalThis.PopFix = (() => {
  const all = (...l) => { const o = new Uint8Array(l.reduce((n, x) => n + x.length, 0)); let p = 0; for (const x of l) { o.set(x, p); p += x.length; } return o; };
  const u16 = (n) => Uint8Array.of(n & 255, n >> 8 & 255), u32 = (n) => Uint8Array.of(n & 255, n >> 8 & 255, n >> 16 & 255, n >>> 24), at16 = (d, p) => d[p] | d[p + 1] << 8, start = (d) => Math.ceil((5 + 4 * (d[0] >> 3)) / 8) + 4, enc = new TextEncoder();
  const tag = (d, p) => { const h = at16(d, p); let l = h & 63, at = p + 2; if (l === 63) { l = at16(d, at) + at16(d, at + 2) * 65536; at += 4; } return { c: h >> 6, s: at, e: at + l }; };
  /* 1. Ruffle's MovieClip.getURL(address, window, 'POST') sends the calling function's variables instead of the clip's, so a scene change would arrive empty.
     A few old Flash instructions in front of the main movie: getURL with a method gathers the clip's own variables and sends them with LoadVars. */
  function sending() {
    const str = (s) => all([0], enc.encode(s), [0]), op = (c, a) => a ? all([c], u16(a.length), a) : Uint8Array.of(c), REG = [4, 0], NULL = [2], UNDEF = [3], push = (...v) => op(0x96, all(...v.map((x) => typeof x === 'number' ? all([7], u32(x)) : typeof x === 'string' ? str(x) : x))), get = (n) => all(push(n), op(0x1c)), jump = (c, by) => op(c, u16(by));
    const NEW = op(0x40), LOCAL = op(0x3c), GETM = op(0x4e), SETM = op(0x4f), CALLM = op(0x52), CALLF = op(0x3d), POP = op(0x17), NOT = op(0x12), EQ = op(0x49), EACH = op(0x55), KEEP = op(0x87, [0]);
    const step = all(get('l'), push(REG), get('this'), push(REG), GETM, SETM), test = all(KEEP, push(NULL), EQ), loop = all(test, jump(0x9d, step.length + 5), step, jump(0x99, -(test.length + 5 + step.length + 5)));
    const send = all(push('l', 0, 'LoadVars'), NEW, LOCAL, get('this'), EACH, loop, get('m'), get('t'), get('u'), push(3), get('l'), push('send'), CALLM, POP, push(UNDEF), op(0x3e));
    const plain = all(get('t'), get('u'), push(2), get('this'), push('popGetURL'), CALLM, POP), body = all(get('m'), NOT, jump(0x9d, send.length), send, plain), fn = all(op(0x9b, all([0], u16(3), enc.encode('u\0t\0m\0'), u16(body.length))), body), proto = all(get('MovieClip'), push('prototype'), GETM);
    return all(proto, push('popGetURL'), proto, push('getURL'), GETM, SETM, proto, push('getURL'), fn, SETM, push(1, 'popGetURL,getURL'), proto, push(3, 'ASSetPropFlags'), CALLF, POP, [0]);
  }
  /* Wide screens: the game's camera follows one number, gameplayWidth. The page says how wide the screen is (popWide, at 480 high). This puts the number in before the game starts, and then, every picture:
     the blue frame is out of sight (its code stays: it opens the travel map), a room narrower than the screen stays whole and centred, the buttons sit at the right edge, popups in the middle.
     Written in a tiny language: v = a value (number, 'path.to.it' or [operator, a, b]), put = path = value, when = if, mine = local variable. */
  function widening() {
    const op = (c, a) => a ? all([c], u16(a.length), a) : Uint8Array.of(c), lit = (x) => op(0x96, typeof x === 'number' ? all([7], u32(x)) : all([0], enc.encode(x), [0])), OP = { '+': 0x47, '-': 0x0b, '/': 0x0d, '<': 0x48, '==': 0x49, num: 0x4a, not: 0x12 };
    const v = (x) => Array.isArray(x) ? all(...x.slice(1).map(v), op(OP[x[0]])) : typeof x === 'number' ? lit(x) : x.split('.').reduce((c, n, i) => i ? all(c, lit(/^\d+$/.test(n) ? +n : n), op(0x4e)) : all(lit(n), op(0x1c)), new Uint8Array(0));
    const put = (path, x) => { const at = path.lastIndexOf('.'); return all(v(path.slice(0, at)), lit(path.slice(at + 1)), v(x), op(0x4f)); }, mine = (n, x) => all(lit(n), v(x), op(0x3c)), when = (c, ...l) => { const b = all(...l); return all(v(c), op(0x12), op(0x9d, u16(b.length)), b); };
    const M = 'com.poptropica.models.', every = all(when('_root.bg_mc', put('_root.bg_mc._visible', 0)), when('_root._nav_mc', put('_root._nav_mc._visible', 0)),
      when('_root.popup_mc', put('_root.popup_mc._y', -110), put('_root.popup_mc._x', ['/', ['-', ['num', '_root.popWide'], 982], 2])), mine('g', M + 'PopModelConst.gameplayMC'), when('g.navBar',
      mine('W', ['num', '_root.popWide']), mine('r', ['-', 'g.camera.scene.rightLimit', 'g.camera.scene.leftLimit']), mine('c', 'W'), when(['<', 'r', 'W'], mine('c', 'r')), when(['<', 'c', 640], mine('c', 640)), when(['not', 'r'], when(['==', 'g._currentframe', 26], mine('c', 640))),
      put(M + 'PopModelConst.gameplayWidth', 'c'), put('g._x', ['/', ['-', 'W', 'c'], 2]), mine('d', ['-', 'c', 640]), mine('h', ['/', 'd', 2]), when(['not', 'g.popD'], put('g.popD', 0)),
      when(['not', ['==', 'g.popD', 'd']], ...['btnMap', 'btnWardrobe', 'btnInventory', 'wardrobeDim', 'wardrobeSelect', 'roomName', 'savingGame'].map((n) => put(`g.navBar.${n}._x`, ['+', `g.navBar.${n}._x`, ['-', 'd', 'g.popD']])),
        ...['menu', 'gameMenu', 'note', 'info'].map((n) => put(`g.${n}._x`, ['+', `g.${n}._x`, ['-', 'd', 'g.popD']])), put('g.takeClick._width', 'c'), put('g.takeClick._x', ['/', 'c', 2]), put('g.navBar.grappleHit._width', 'c'), put('g.navBar.grappleHit._x', ['/', 'c', 2]), put('g.popD', 'd')),
      ...['popupClip', 'popupClip2', 'popupBack', 'popupClose', 'mcUnpauseLayer'].map((n) => when(`g.${n}`, put(`g.${n}._x`, 'h'))), put('g.popupBack.bg._x', ['-', 0, 'h']), put('g.popupBack.bg._width', 'c'),
      when('_root.popPad', ...['g.camera.scene.pausedGame', 'g.popupBack._visible', 'c', 'g._x', ['+', 'g.camera._y', 'g.camera.scene.char._y'], ['+', ['+', 'g._x', 'g.camera._x'], 'g.camera.scene.char._x']].map(v), lit('popAt'), lit(7), v('flash.external.ExternalInterface'), lit('call'), op(0x52), op(0x17))));
    /* on a phone (popEach) only every few steps: each of these lookups costs time there. popPad: where the character is, for controllers */
    const now = all(put('_root.popN', ['+', '_root.popN', 1]), when(['<', '_root.popEach', '_root.popN'], put('_root.popN', 0), every)), each = all(op(0x9b, all([0], u16(0), u16(now.length))), now);
    return all(when('_root.popWide', put('_root.popN', 0), put(M + 'PopAppStates.state_gameplay_dimensions.1.width', ['num', '_root.popWide']), put(M + 'PopAppStates.state_gameplay_positioning.1.x', 0), put(M + 'PopAppStates.state_gameplay_positioning.1.y', 0), lit(-7), lit('popWidth'), lit(2), v('_root'), lit('createEmptyMovieClip'), op(0x52), op(0x17), v('_root.popWidth'), lit('onEnterFrame'), each, op(0x4f)), [0]);
  }
  const action = (c) => all(u16(12 << 6 | 63), u32(c.length), c);
  function scenes(d) {
    let at = start(d); const h = at16(d, at); if (h >> 6 === 69) at += 2 + (h & 63); let last = -1; for (let p = at; p < d.length;) { const t = tag(d, p); if (t.c === 12) last = p; p = t.e; }
    return last < 0 ? all(d.subarray(0, at), action(sending()), d.subarray(at)) : all(d.subarray(0, at), action(sending()), d.subarray(at, last), action(widening()), d.subarray(last));
  }
  /* 2. Old Flash marked nearly every see-through shape as a "layer" and drew shadows with "multiply". Ruffle draws each of them into a picture as large as the whole
     scene, hundreds at once: gigabytes, and slow. For a single shape a layer looks the same as none, and a one-colour multiply is a see-through dark shape. Real groups stay. */
  function bits(d, p) { let at = p * 8; return { u(n) { let v = 0; for (; n--; at++) v = v * 2 + (d[at >> 3] >> (7 - (at & 7)) & 1); return v; }, s(n) { const v = this.u(n); return n && v >= 2 ** (n - 1) ? v - 2 ** n : v; }, end: () => Math.ceil(at / 8) }; }
  function colour(d, t) {                                                          /* the one colour of a shape, or null */
    const kind = t.c === 2 ? 1 : t.c === 22 ? 2 : t.c === 32 ? 3 : t.c === 83 ? 4 : 0; if (!kind) return null; let p = t.s + 2; const box = () => { const r = bits(d, p), n = r.u(5); r.u(n); r.u(n); r.u(n); r.u(n); p = r.end(); }; box(); if (kind === 4) { box(); p++; }
    const wide = kind > 2 ? 4 : 3; let c = null; const same = () => { const x = [d[p], d[p + 1], d[p + 2], wide > 3 ? d[p + 3] : 255]; p += wide; if (c && c.some((v, k) => v !== x[k])) return false; c = x; return true; };
    let n = d[p++]; if (n > 40) return null; while (n--) if (d[p++] !== 0 || !same()) return null;                       /* fills */
    n = d[p++]; if (n > 40) return null; while (n--) { p += 2; if (kind === 4) { const f = d[p]; p += 2; if ((f >> 4 & 3) === 2) p += 2; if (f & 8) return null; } if (!same()) return null; } return c;   /* lines */
  }
  const colourTerms = (m, a) => { const s = [], put = (v, n) => { for (let i = n - 1; i >= 0; i--) s.push(v >> i & 1); }; put(1, 1); put(1, 1); put(10, 4); for (const v of [...m, ...a]) put(v & 1023, 10); while (s.length % 8) s.push(0); const o = new Uint8Array(s.length / 8); s.forEach((b, i) => { o[i >> 3] |= b << (7 - (i & 7)); }); return o; };
  function layers(d) {
    const from = start(d), shapes = new Map(), sprites = new Map(); let any = false, n = 0;
    const walk = (p, end) => { while (p < end) { const t = tag(d, p); if ([2, 22, 32, 46, 83, 84].includes(t.c)) shapes.set(at16(d, t.s), t); if (t.c === 39) { sprites.set(at16(d, t.s), t); walk(t.s + 4, t.e); } if (t.c === 70 && d[t.s + 1] & 2) any = true; p = t.e; } }; walk(from, d.length); if (!any) return null;
    const known = new Map(), single = (id, deep = 0) => {                          /* the one still shape in a clip, however often wrapped */
      if (shapes.has(id)) return shapes.get(id); if (!sprites.has(id) || deep > 12) return null; if (known.has(id)) return known.get(id); let p = sprites.get(id).s + 4, end = sprites.get(id).e, ids = [], ok = true;
      while (p < end && ok) { const t = tag(d, p); if (t.c === 4) ok = false; if (t.c === 26 || t.c === 70) { const f = d[t.s]; if (f & 1 || !(f & 2) || (t.c === 70 && d[t.s + 1] & 3 && d[t.s + 1] & 1)) ok = false; else ids.push(at16(d, t.s + (t.c === 70 ? 4 : 3))); } p = t.e; } const r = ok && ids.length === 1 ? single(ids[0], deep + 1) : null; known.set(id, r); return r; };
    const place = (t) => {
      const s = t.s, f = d[s], g = d[s + 1]; if (!(g & 2) || g & 1 || g & 8) return null; let p = s + 4, id = -1, clear = false, mul = [256, 256, 256, 256], add = [0, 0, 0, 0]; if (f & 2) { id = at16(d, p); p += 2; }
      if (f & 4) { const r = bits(d, p); for (let k = 0; k < 2; k++) if (r.u(1)) { const w = r.u(5); r.u(w); r.u(w); } const w = r.u(5); r.u(w); r.u(w); p = r.end(); }
      const c0 = p; if (f & 8) { const r = bits(d, p), ha = r.u(1), hm = r.u(1), w = r.u(4); if (hm) mul = mul.map(() => r.s(w)); if (ha) add = add.map(() => r.s(w)); clear = mul[3] !== 256 || add[3] !== 0; p = r.end(); } const c1 = p;
      if (f & 16) p += 2; if (f & 32) { while (d[p]) p++; p++; } if (f & 64) p += 2; const mode = d[p], alone = f & 2 && !(f & 1) ? single(id) : null;
      if (mode === 2 && (!clear || alone)) { const o = d.slice(s, t.e); o[p - s] = 0; return o; }
      if (mode === 3 && alone && !add.some((x) => x) && mul[0] === 256 && mul[1] === 256 && mul[2] === 256) { const c = colour(d, alone); if (!c) return null; const low = Math.min(c[0], c[1], c[2]) / 255; if (low > .995) return null;
        const x = [0, 1, 2].map((k) => Math.round(153 * (1 - (1 - c[k] / 255) / (1 - low)))), o = all(d.subarray(s, c0), colourTerms([0, 0, 0, Math.round(mul[3] * (1 - low))], [...x, 0]), d.subarray(c1, t.e)); o[0] |= 8; o[p - s + (o.length - (t.e - s))] = 0; return o; }
      return null;
    };
    const head = (c, l) => all(u16(c << 6 | 63), u32(l)), size = (l) => l.reduce((a, x) => a + x.length, 0);
    const build = (p, end, out) => { let kept = p; while (p < end) { const t = tag(d, p); let o = null; if (t.c === 70) { const b = place(t); if (b) { n++; o = [head(70, b.length), b]; } } else if (t.c === 39) { const before = n, l = [d.subarray(t.s, t.s + 4)]; build(t.s + 4, t.e, l); if (n > before) o = [head(39, size(l)), ...l]; } if (o) { out.push(d.subarray(kept, p), ...o); kept = t.e; } p = t.e; } out.push(d.subarray(kept, end)); return out; };
    const out = build(from, d.length, [d.subarray(0, from)]); return n ? all(...out) : null;
  }
  /* 3. Arms and legs (char.swf). Every character's four limbs were worked out and drawn anew at every step, with some 200 slow lookups each, moving or not. The same sums here with registers, and
     nothing at all while the limb stays as it was: the largest single cost of a street full of people. New too: a jacket can say what colour its sleeve is ("sleeve"), then the arm wears it. */
  /* puts code in the place of "gone" bytes at p and corrects the lengths of the tags around it (only tags with a long length can be stretched) */
  function stretch(from, p, gone, b, at) {
    const l = [], more = b.length - gone; for (let q = start(from), end = from.length; q < end;) { const t = tag(from, q); if (at >= t.s && at < t.e) { l.push([q, t]); if (t.c !== 39) break; q = t.s + 4; end = t.e; } else q = t.e; }
    if (!l.length || l.some(([q, t]) => t.s - q !== 6)) return null; const o = all(from.subarray(0, p), b, from.subarray(p + gone)); for (const [q, t] of l) o.set(u32(t.e - t.s + more), q + 2); return o;
  }
  function limbs(d) {
    const op = (c, a) => a ? all([c], u16(a.length), a) : Uint8Array.of(c), str = (x) => op(0x96, all([0], enc.encode(x), [0])), int = (x) => op(0x96, all([7], u32(x))), num = (x) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, x, true); return op(0x96, all([6], b.subarray(4), b.subarray(0, 4))); };
    const R = (n) => op(0x96, [4, n]), S = (n) => all(op(0x87, [n]), op(0x17)), G = (n) => all(str(n), op(0x1c)), M = (n) => all(str(n), op(0x4e)), SUB = op(0x0b), MUL = op(0x0c), DIV = op(0x0d), ADD = op(0x47), NOT = op(0x12), EQ = op(0x49), LESS = op(0x48), POP = op(0x17), jump = (c, by) => op(c, u16(by)), IF = 0x9d;
    const unless = (c, b) => all(c, jump(IF, b.length), b), call = (o, n, ...a) => all(...a.reverse(), int(a.length), o, str(n), op(0x52)), math = (n, x) => call(G('Math'), n, x), set = (n, x) => all(R(2), str(n), x, op(0x4f));
    const line = (w, c) => all(call(R(3), 'lineStyle', w, c, G('lineAlpha')), POP, call(R(3), 'moveTo', int(0), int(0)), POP, call(R(3), 'curveTo', R(10), R(11), R(4), R(5)), POP);
    const SHOE = [2, -1, -30, 0]; const body = (arm) => {
      const keys = [['delX', 4], ['delY', 5], ['popC', 7], ['popS', 6], ['popA', 8]], stop = all(op(0x96, [3]), op(0x3e)); let same = stop; for (const [n, r] of [...keys].reverse()) same = all(R(2), M(n), R(r), EQ, NOT, jump(IF, same.length), same);
      const turn = all(num(arm ? -Math.PI / 2 : Math.PI / 2), R(12), R(9), SUB, MUL, R(12), DIV, S(13), math('cos', R(13)), S(14), math('sin', R(13)), S(15), R(10), R(14), MUL, R(11), R(15), MUL, SUB, S(16), R(10), R(15), MUL, R(11), R(14), MUL, ADD, S(11), R(16), S(10));
      const plain = line(G('lineWidth'), R(7)), W = (n) => all(R(17), M(n)), curve = (w, c, al, x0, y0, cx, cy, x1, y1) => all(call(R(3), 'lineStyle', int(w), c, al), POP, call(R(3), 'moveTo', x0, y0), POP, call(R(3), 'curveTo', cx, cy, x1, y1), POP);
      /* a sleeve: from the shoulder down to "sleeveTo" percent of the arm, dark edge, cloth, a lighter fold; from "cuffAt" percent a cuff in its own colour. 14 = that part of the way, 15, 16 = the point there */
      const part = (n, el) => all(int(el), S(14), unless(all(W(n), NOT), all(W(n), int(100), DIV, S(14)))), on = (e, c) => all(e, R(14), MUL, c, int(1), R(14), SUB, MUL, int(2), MUL, ADD, R(14), MUL), spot = all(on(R(4), R(10)), S(15), on(R(5), R(11)), S(16)), mix = (c, e) => all(c, int(1), R(14), SUB, MUL, e, R(14), MUL, ADD);
      const C = (r) => all(R(r), R(14), MUL), al = G('lineAlpha'), cloth0 = all(part('sleeveTo', 1), spot, unless(all(W('sleeveTo'), NOT), plain),
        curve(15, W('edge'), al, int(0), int(0), C(10), C(11), R(15), R(16)), curve(11, W('sleeve'), al, int(0), int(0), C(10), C(11), R(15), R(16)), curve(3, W('fold'), al, int(-2), int(2), all(C(10), int(2), SUB), C(11), all(R(15), int(2), SUB), R(16)),
        unless(all(W('cuffAt'), NOT), all(part('cuffAt', 1), spot, curve(16, W('edge'), al, R(15), R(16), mix(R(10), R(4)), mix(R(11), R(5)), R(4), R(5)), curve(12, W('cuff'), al, R(15), R(16), mix(R(10), R(4)), mix(R(11), R(5)), R(4), R(5)))));
      const lower = all(part('legFrom', 1), spot, call(R(3), 'lineStyle', G('lineWidth'), R(7), al), POP, call(R(3), 'moveTo', R(15), R(16)), POP, call(R(3), 'curveTo', mix(R(10), R(4)), mix(R(11), R(5)), R(4), R(5)), POP), below = all(lower, jump(0x99, plain.length));   /* under a long coat only the lower part of a leg shows */
      const pad = unless(all(W('padTo'), NOT), all(part('padTo', 1), spot, curve(18, W('edge'), al, int(0), int(0), C(10), C(11), R(15), R(16)), curve(14, W('pad'), al, int(0), int(0), C(10), C(11), R(15), R(16))));   /* a shoulder pad that goes with the arm */
      /* trousers ("leg" and friends in the pants part): the same, from the hip or from under a long coat ("legFrom") down to "legTo", with square ends; then cuffs or boots, and shoes laid over the feet */
      const span = (n, back, el) => all(int(el), S(14), unless(all(W(n), NOT), all(W(n), int(100), DIV, S(14))), R(14), num(back), SUB, S(14), on(R(4), R(10)), S(20), on(R(5), R(11)), S(21), R(18), R(14), ADD, int(2), R(18), MUL, R(14), MUL, SUB, S(19), R(18), R(14), MUL, S(12), R(10), R(19), MUL, R(4), R(12), MUL, ADD, S(22), R(11), R(19), MUL, R(5), R(12), MUL, ADD, S(23));
      const tube = (w, c, dx = 0) => all(call(R(3), 'lineStyle', w, c, al, op(0x96, [5, 0]), str('normal'), str('none')), POP, call(R(3), 'moveTo', all(R(15), int(dx), ADD), R(16)), POP, call(R(3), 'curveTo', all(R(22), int(dx), ADD), R(23), all(R(20), int(dx), ADD), R(21)), POP), from14 = all(R(14), S(18), spot);
      const legs = unless(all(G('body'), M('pants'), S(17), R(17), M('leg'), NOT), unless(all(int(0), S(18), G('body'), M('overshirt'), M('legFrom'), S(13), unless(R(13), all(W('legFrom'), S(13))), unless(all(R(13), NOT), all(R(13), int(100), DIV, S(18))), R(18), S(14), spot, span('legTo', 0, 1), R(18), num(.93), LESS, NOT), all(
        tube(all(W('legW'), int(4), ADD), W('legEdge')), span('legTo', .03, 1), tube(W('legW'), W('leg')), tube(int(3), W('legFold'), 4),
        unless(all(W('legCuffAt'), NOT), all(part('legCuffAt', 1), unless(all(R(18), R(14), LESS, NOT), from14), R(18), S(14), spot, span('legTo', 0, 1), tube(all(W('legCuffW'), int(4), ADD), W('legEdge')), span('legTo', .03, 1), tube(W('legCuffW'), W('legCuff')))),
        unless(all(W('shoe'), NOT), unless(all(R(2), M('popShoe')), all(call(R(2), 'createEmptyMovieClip', str('popShoe'), int(60)), S(13), ...[[17, 'legEdge'], [12.5, 'shoe']].map(([w, c]) => all(call(R(13), 'lineStyle', num(w), W(c), int(100)), POP, call(R(13), 'moveTo', num(SHOE[0]), num(SHOE[1])), POP, call(R(13), 'lineTo', num(SHOE[2]), num(SHOE[3])), POP))))))));
      const cloth = all(cloth0, pad, jump(0x99, plain.length)), wear = (n) => all(G('body'), M(n), S(17), R(17), M('sleeve'), S(6));
      return all(G('clip'), S(2), G('joint'), S(3), R(2), M('_x'), R(3), M('_x'), SUB, S(4), R(2), M('_y'), R(3), M('_y'), SUB, S(5),
        arm ? all(wear('overshirt'), unless(R(6), wear('shirt'))) : all(G('body'), M('overshirt'), M('legFrom'), S(6), unless(R(6), all(G('body'), M('pants'), M('legFrom'), S(6))), unless(all(G('body'), M('pants'), M('leg'), NOT), all(str('a'), R(6), ADD, G('body'), M('pants'), M('leg'), ADD, S(6)))), G('lineColor'), S(7), arm ? [] : unless(all(G('colorPants'), NOT), all(G('pantsColor'), S(7))), G('lineAlpha'), G('lineWidth'), int(1000), MUL, ADD, S(8),
        same, ...keys.map(([n, r]) => set(n, R(r))), math('sqrt', all(R(4), R(4), MUL, R(5), R(5), MUL, ADD)), S(9), unless(R(9), all(num(.01), S(9))), R(4), int(40), MUL, R(9), DIV, S(10), R(5), int(40), MUL, R(9), DIV, S(11),
        int(60), S(12), unless(all(R(1), M('isCreature')), all(int(80), S(12))), unless(all(R(9), R(12), LESS, NOT), turn), call(R(3), 'clear'), POP, arm ? all(unless(all(R(6), NOT), cloth), plain) : all(G('body'), M('overshirt'), S(17), unless(W('legFrom'), all(G('body'), M('pants'), S(17))), unless(all(W('legFrom'), NOT), below), plain, legs), stop);
    };
    let o = null; for (const [name, arm] of [['swing', true], ['walk', false]]) {
      const head = all([0x8e, 0x19 + name.length - (arm ? 5 : 4), 0], enc.encode(name), [0, 2, 0, 2, 0xaa, 0, 0], enc.encode('clip'), [0, 0], enc.encode('joint'), [0]), from = (o || d); if (name === 'swing') head[1] = 0x1a;
      let at = -1; for (let i = from.indexOf(0x8e); i >= 0; i = from.indexOf(0x8e, i + 1)) if (head.every((x, k) => from[i + k] === x)) { at = i; break; } if (at < 0) continue; const f = at + head.length + 2; let p = f; while (p < f + 60 && !(from[p] === 0x8e && from[p + 1] === 8 && from[p + 2] === 0)) p++; if (p >= f + 60) continue;
      const size = at16(from, p + 9), b = body(arm), n = stretch(from, p + 11, size, b, at); if (!n) continue; o = n; o[p + 6] = 24; o.set(u16(b.length), p + 9); o.set(u16(at16(from, f - 2) + b.length - size), f - 2);
    }
    /* People who just stand there went through all of walking, falling, walls and floors at every step: four fifths of a street's work. They now do so every fourth step; whether to
       set off is still decided at every one. Not for the player, nor for anyone moving, following or being led by the story */
    { const from = o || d, name = enc.encode('playerMovement'), head = all([0x8e, name.length + 8, 0], name, [0, 0, 0, 4, 0xe9, 0]); let at = -1; for (let i = from.indexOf(0x8e); i >= 0; i = from.indexOf(0x8e, i + 1)) if (head.every((x, k) => from[i + k] === x)) { at = i; break; }
      if (at >= 0) {
        const put = (n, x) => all(str(n), x, op(0x1d)), when = (n, b) => all(n, NOT, jump(IF, b.length), b), rest = all(put('popZ', int(0))), think = all(unless(all(R(3), M('pausedGame')), unless(G('Static'), all(int(0), str('chooseTarget'), op(0x3d), POP))), op(0x96, [3]), op(0x3e));
        let b = all(put('popZ', all(G('popZ'), int(0), op(0x61), int(1), ADD)), int(3), G('popZ'), LESS, jump(IF, think.length), think, rest);
        for (const n of ['leftIsDown', 'rightIsDown', 'upIsDown', 'downIsDown', 'trackingClip', 'tracking', 'following', 'warping', 'checkHits', 'jumping']) b = unless(G(n), b); b = when(all(G('speed'), int(1), LESS), b); b = when(all(int(-1), G('speed'), LESS), b); b = when(all(G('charState'), str('stand'), EQ), b); b = when(G('npc'), b);
        const f = at + head.length + 2, size = at16(from, f - 2), n = stretch(from, f, 0, b, at); const A = (n) => all(G('avatar'), M(n)), H = (n) => all(A('hair'), M(n)), B = all(A('head'), M('popBrow')), skin = A('skinColor'), key = all(skin, H('b0'), op(0x47)),
          /* bare forehead under new hair: the head's own outline would run across it from eye to eye. A line in the skin's colour lies over it, above the head and below the eyes (Flash depth 10) */
          brow = unless(all(H('b4'), NOT), unless(all(B, M('key'), key, EQ), all(call(A('head'), 'createEmptyMovieClip', str('popBrow'), int(-16374)), POP, call(B, 'lineStyle', int(6), skin, int(100)), POP, call(B, 'moveTo', H('b0'), H('b1')), POP, call(B, 'curveTo', H('b2'), H('b3'), H('b4'), H('b5')), POP, B, str('key'), key, op(0x4f)))), to = (n, x) => all(A('hair'), str(n), x, op(0x4f)), tie0 = unless(all(A('hair'), M('tight'), NOT), all(to('_x', all(A('head'), M('_x'), int(11), ADD)), to('_y', all(A('head'), M('_y'), int(10), SUB)), to('_rotation', all(A('head'), M('_rotation'))), brow));   /* walking pushes head and hair by different amounts: the new hair is set back on the head at the end */
        const F = (n) => all(A('head'), M('facial'), M(n)), K = all(A('head'), M('popBack')), key2 = all(skin, F('h0'), op(0x47)),   /* a hood hides the hair ("hideHair"): skin fills its opening above the head */
          back = unless(all(F('h4'), NOT), unless(all(K, M('key'), key2, EQ), all(call(A('head'), 'createEmptyMovieClip', str('popBack'), int(-16375)), POP, call(K, 'lineStyle', F('hw'), skin, int(100)), POP, call(K, 'moveTo', F('h0'), F('h1')), POP, call(K, 'curveTo', F('h2'), F('h3'), F('h4'), F('h5')), POP, K, str('key'), key2, op(0x4f))));let tie = all(tie0, back);
        const n2 = n && stretch(n, f + b.length + size, 0, tie, at); if (n2) { n2.set(u16(size + b.length + tie.length), f - 2); o = n2; }
      } }
    /* Hair, head and pack hang on springs. The new hair ("tight") covers the forehead, so it must not trail: it goes wherever the head goes, at the same moment */
    { const from = o || d, head = all([0x8e, 0x3d, 0], enc.encode('follow'), [0, 7, 0, 3, 0x29, 0]); let at = -1; for (let i = from.indexOf(0x8e); i >= 0; i = from.indexOf(0x8e, i + 1)) if (head.every((x, k) => from[i + k] === x)) { at = i; break; }
      if (at >= 0) {
        const f = at + 64, own = (r, n) => all(R(r), M(n)), put = (r, n, x) => all(R(r), str(n), x, op(0x4f)), stop = all(op(0x96, [3]), op(0x3e)), axis = (v, del, x) => all(own(1, v), own(2, x), own(1, del), ADD, own(1, x), SUB, own(1, 'k'), MUL, ADD, own(1, 'damp'), MUL, S(3), put(1, v, R(3)), put(1, x, all(own(1, x), R(3), ADD)));
        const tilt = put(1, '_rotation', all(own(1, 'vy'), int(2), DIV)), turned = put(1, '_rotation', all(own(2, 'radians2'), int(180), MUL, num(Math.PI), DIV, num(.8), MUL, int(180), ADD)), pack = put(1, '_rotation', all(own(1, '_rotation'), own(2, '_rotation'), own(1, '_rotation'), SUB, int(2), DIV, ADD));
        const other = all(own(1, 'doRotation'), NOT, NOT, jump(IF, tilt.length + 5), tilt, jump(0x99, turned.length), turned), hairs = all(own(1, '_parent'), M('hair'), S(4), unless(all(own(4, 'tight'), NOT), all(put(4, '_x', all(own(1, '_x'), int(11), ADD)), put(4, '_y', all(own(1, '_y'), int(10), SUB)), put(4, '_rotation', own(1, '_rotation')))));
        const b = all(unless(all(own(1, 'tight'), NOT), stop), own(1, 'target'), S(2), axis('vx', 'delX', '_x'), axis('vy', 'delY', '_y'), own(1, '_name'), S(5), R(5), str('pack'), EQ, jump(IF, other.length + 5), other, jump(0x99, pack.length), pack, unless(all(R(5), str('head'), EQ, NOT), hairs));
        let p = f; while (p < f + 420 && !(from[p] === 0x8e && from[p + 1] === 8 && from[p + 2] === 0)) p++; const size = at16(from, p + 9), n = p < f + 420 && size === 418 && stretch(from, p + 11, size, b, at);
        if (n) { n[p + 6] = 6; n.set(u16(b.length), p + 9); n.set(u16(at16(from, f - 2) + b.length - size), f - 2); o = n; }
      } }
    return o;
  }
  /* 4. The travel map gets a stop for our own island (island/lastshow/mapstop.bin: its picture, then the tags that set it down). It gets a page of its own in front of the others, so page1 to page5 become page2 to page6; the map finds pages and stops by name */
  function stop(d, part) {
    const n = at16(part, 0) + at16(part, 2) * 65536, defs = part.subarray(4, 4 + n), put = part.subarray(4 + n);
    for (let p = start(d); p < d.length;) { const t = tag(d, p); if (t.c === 39 && at16(d, t.s) === 189 && t.s - p === 6) { let q = t.s + 4; while (tag(d, q).c !== 1) { const e = tag(d, q).e; for (let i = q; i <= e - 6; i++) if (d[i] === 112 && d[i + 1] === 97 && d[i + 2] === 103 && d[i + 3] === 101 && d[i + 4] > 48 && d[i + 4] < 54 && !d[i + 5]) d[i + 4]++; q = e; } return all(d.subarray(0, p), defs, d.subarray(p, p + 2), u32(t.e - t.s + put.length), d.subarray(t.s, q), put, d.subarray(q)); } p = t.e; }
    return null;
  }
  return { scenes, layers, limbs, stop, whole: (file, inside) => { const h = file.slice(0, 8); h[0] = 0x46; h.set(u32(inside.length + 8), 4); return all(h, inside); } };
})();
