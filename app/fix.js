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
  return { scenes, layers, whole: (file, inside) => { const h = file.slice(0, 8); h[0] = 0x46; h.set(u32(inside.length + 8), 4); return all(h, inside); } };
})();
