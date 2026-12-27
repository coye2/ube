/* Controllers. The stick or D-pad walks the character inside the game itself (popStick in fix.js), A jumps, X talks to, opens or takes what stands nearest; the game tells which and where, and its
   button is drawn above it. In conversations, menus and maps the stick goes from choice to choice. The right stick moves the pointer for anything else. Mouse and touch stay as they were:
   whichever was used last counts. Edge on Xbox gives a page the controller only in its "game controls" mode; without it the right stick (it arrives as scrolling) and the D-pad (arrow keys) walk too. */
(() => {
  const XBOX = (/Xbox/i.test(navigator.userAgent) || localStorage.getItem('popXbox') === '1'), W = { x: 0, y: 0, left: 0, wide: 640, at: -1e9, busy: false }, cur = { x: 400, y: 240, at: -1e9 }; let held = false, was = [], walk = { x: 0, y: 0, until: 0 }, keys = new Set(), last = 0, busy = false;
  const S = { on: false, x: 0, y: 0, a: 0, use: 0, near: '', list: [], ui: 0, pick: -1, next: 0, kind: 'xbox', seen: 0, hint: '' };
  window.popAt = (x, y, left, wide, popup, paused) => { if (typeof x !== 'number' || x !== x) return; W.x = x; W.y = y; W.left = left || 0; W.wide = wide || 640; W.busy = !!popup || !!paused; W.at = performance.now(); };
  window.popPadIn = () => { if (!S.on) return ''; const s = [Math.round(S.x * 100), Math.round(S.y * 100), S.a ? 1 : 0, S.use ? 1 : 0, performance.now() - cur.at < 2500 ? 1 : 0].join(','); S.use = 0; return s; };
  window.popPadOut = (near, list, ui) => { S.near = near || ''; S.ui = ui; const l = list ? list.split(';').map((s) => { const q = s.split(','), [a, b, c, d] = q.slice(-4).map(Number); return { n: q[0], x: a, y: b, w: c - a, h: d - b, cx: (a + c) / 2, cy: (b + d) / 2 }; }).filter((q, i, l) => !l.slice(0, i).some((e) => Math.abs(e.x - q.x) + Math.abs(e.y - q.y) + Math.abs(e.w - q.w) + Math.abs(e.h - q.h) < 6)) : [];
    const old = S.list[S.pick]; S.list = l; S.pick = !l.length ? -1 : old ? Math.max(0, l.findIndex((q) => q.n === old.n && Math.hypot(q.cx - old.cx, q.cy - old.cy) < 40)) : 0; if (l.length && !old) S.pick = l.reduce((m, q, i) => q.cy * 3 + q.cx < l[m].cy * 3 + l[m].cx ? i : m, 0); draw(); };
  const movie = () => document.getElementById('game'), canvas = () => movie()?.player?.shadowRoot?.querySelector('canvas');
  function send(kind, x, y) { const c = canvas(), m = movie(); if (!c) return; const r = c.getBoundingClientRect(), k = r.width / m.width; cur.x = Math.max(2, Math.min(m.width - 2, x)); cur.y = Math.max(2, Math.min(m.height - 2, y));
    c.dispatchEvent(new PointerEvent(kind, { bubbles: true, composed: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: kind === 'pointermove' ? -1 : 0, buttons: kind === 'pointerup' ? 0 : held || kind === 'pointerdown' ? 1 : 0, clientX: r.left + cur.x * k, clientY: r.top + cur.y * k })); }
  const hold = (x, y) => { send('pointermove', x, y); if (!held) { held = true; send('pointerdown', x, y); } }, drop = (x = cur.x, y = cur.y) => { if (!held) return; send('pointermove', x, y); held = false; send('pointerup', x, y); };
  function click(x, y) { if (busy) return; busy = true; drop(); send('pointermove', x, y); const wait = (ms, f) => setTimeout(() => requestAnimationFrame(f), ms); wait(90, () => { held = true; send('pointerdown', x, y); wait(110, () => { held = false; send('pointerup', x, y); wait(50, () => { busy = false; }); }); }); }
  window.popState = () => ({ live: performance.now() - W.at < 900, busy: W.busy }); window.popClick = (w) => { const r = W.left + W.wide - 640; if (w === 'resume') { if (W.busy) click(W.left + W.wide / 2, 240); } else click(...({ items: [r + 516, 22], closet: [r + 562, 22], map: [r + 612, 24], pause: [W.left + 14, 14] })[w]); };
  window.popB = () => { if (W.busy) click(W.left + (W.wide - 640) / 2 + 601, 16); };
  /* ---- the buttons as they look on the controller in hand */
  const kindOf = (id) => /054c|sony|dualsense|dualshock|playstation|^wireless controller/i.test(id) ? 'ps' : /057e|nintendo|switch|pro controller|joy-?con/i.test(id) ? 'nin' : 'xbox';
  const face = { xbox: [['A', '#6cc04a'], ['B', '#e5483f'], ['X', '#3c8fe0'], ['Y', '#f2c230']], nin: [['B', '#fff'], ['A', '#fff'], ['Y', '#fff'], ['X', '#fff']] };
  const shape = [['#8fb4ff', '<path d="M11 11 21 21M21 11 11 21"/>'], ['#ff7d86', '<circle cx="16" cy="16" r="6.4"/>'], ['#f0a0d8', '<rect x="10.4" y="10.4" width="11.2" height="11.2" rx=".6"/>'], ['#5fe0bd', '<path d="M16 9.6 22.6 21H9.4Z"/>']];
  function glyph(i, s = 26) {
    const svg = (b) => `<svg viewBox="0 0 32 32" width="${s}" height="${s}" aria-hidden="true">${b}</svg>`, disc = '<circle cx="16" cy="16" r="15" fill="#20242c" stroke="#fff" stroke-width="1.6"/>', word = (t, c, z = 17) => `<text x="16" y="${16 + z * .36}" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-weight="700" font-size="${z}" fill="${c}">${t}</text>`;
    if (i < 4) return S.kind === 'ps' ? svg(disc + `<g fill="none" stroke="${shape[i][0]}" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round">${shape[i][1]}</g>`) : svg(disc + word(...face[S.kind][i]));
    if (i === 'stick') return svg(disc + '<circle cx="16" cy="16" r="8" fill="none" stroke="#fff" stroke-width="2"/><path d="M16 3.4l2.6 3h-5.2zM16 28.6l2.6-3h-5.2zM3.4 16l3-2.6v5.2zM28.6 16l-3-2.6v5.2z" fill="#fff"/>');
    if (i === 9) return S.kind === 'nin' ? svg(disc + '<path d="M9 16h14M16 9v14" stroke="#fff" stroke-width="3"/>') : svg(disc + '<path d="M9.5 11h13M9.5 16h13M9.5 21h13" stroke="#fff" stroke-width="2.2"/>');
    if (i === 8) return svg(disc + (S.kind === 'nin' ? '<path d="M9 16h14" stroke="#fff" stroke-width="3"/>' : S.kind === 'ps' ? '<rect x="12.500" y="9" width="7" height="14" rx="3.500" fill="none" stroke="#fff" stroke-width="2"/>' : '<g fill="#20242c" stroke="#fff" stroke-width="1.900"><rect x="8.500" y="9" width="10" height="9" rx="1"/><rect x="13" y="14" width="10" height="9" rx="1"/></g>'));
    const t = { xbox: { 4: 'LB', 5: 'RB' }, ps: { 4: 'L1', 5: 'R1' }, nin: { 4: 'L', 5: 'R' } }[S.kind][i]; return `<svg viewBox="0 0 44 32" width="${s * 1.375}" height="${s}" aria-hidden="true"><rect x="1" y="5" width="42" height="22" rx="8" fill="#20242c" stroke="#fff" stroke-width="1.6"/><text x="22" y="21.6" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-weight="700" font-size="15" fill="#fff">${t}</text></svg>`;
  }
  const yes = () => S.kind === 'nin' ? 1 : 0, no = () => S.kind === 'nin' ? 0 : 1;
  /* the page's own buttons carry their controller button too */
  window.popGlyphs = () => { const m = document.getElementById('wear'); m?.classList.toggle('pad', S.on); for (const e of document.querySelectorAll('#wear [data-g], #wearb [data-g]')) { const k = S.on ? S.kind : ''; if (e.dataset.k === k) continue; e.dataset.k = k; e.innerHTML = k && glyph(e.dataset.g === 'no' ? no() : e.dataset.g === '2' ? 2 : +e.dataset.g, e.closest('#wearb') ? 23 : 28); } };
  window.popGlyph = glyph; window.popPadOn = () => S.on;
  let box = null; const css = '#popPad{position:fixed;inset:0;pointer-events:none;z-index:4;font:800 max(15px,2.300vh)/1.200 Grandstander,ui-rounded,system-ui,sans-serif;color:var(--foam,#fff)}#popPad>div{position:absolute;display:flex;align-items:center;gap:6px;white-space:nowrap}#popPad svg{display:block;flex:none}#popNear{transform:translate(-50%,-100%);background:var(--foam,#fff);color:var(--ink,#10233a);border-radius:.3em 1.200em 1em .4em;padding:.22em .75em .12em .3em}#popNear::after{content:"";position:absolute;left:50%;top:99%;border:.45em solid transparent;border-top-color:var(--foam,#fff);translate:-50% 0}#popRing{border:4px solid var(--go,#ffd84a);border-radius:14px;box-shadow:0 0 0 2px var(--ink,#0b3a5c),inset 0 0 0 2px var(--ink,#0b3a5c);box-sizing:border-box;transition:left .09s,top .09s,width .09s,height .09s}#popRing svg{position:absolute;right:-15px;bottom:-15px}#popHint{left:50%;bottom:calc(10px + env(safe-area-inset-bottom));transform:translateX(-50%);background:var(--ink,#10233a);border-radius:.4em 1em .5em .9em;padding:.4em 1em .32em .6em;gap:14px!important}#popHint span{display:flex;align-items:center;gap:6px}#popPad [hidden]{display:none!important}';
  function draw() {
    popGlyphs();
    if (!S.on) { if (box) box.hidden = true; return; }
    if (!box) { const s = document.createElement('style'); s.textContent = css; document.head.append(s); box = document.createElement('div'); box.id = 'popPad'; { const h = document.getElementById('hud'); if (h) box.style.cssText = h.style.cssText; } box.innerHTML = '<div id="popNear" hidden></div><div id="popRing" hidden></div><div id="popHint" hidden></div>'; document.body.append(box); }
    box.hidden = !!document.querySelector('.closet,.sheet,.flying'); const c = canvas(), m = movie(); if (!c || !m) return; const r = c.getBoundingClientRect(), k = r.width / m.width, [near, ring, hint] = box.children, z = Math.max(24, Math.min(40, r.height / 15));
    const q = S.list[S.pick], free = performance.now() - cur.at < 2500; ring.hidden = !q || free; if (q && !free) { const p = 5; Object.assign(ring.style, { left: r.left + q.x * k - p + 'px', top: r.top + q.y * k - p + 'px', width: q.w * k + 2 * p + 'px', height: q.h * k + 2 * p + 'px' }); if (ring.dataset.k !== S.kind) { ring.dataset.k = S.kind; ring.innerHTML = glyph(yes(), z); } }
    const n = S.ui || free || window.popFighting?.() ? '' : S.near; near.hidden = !n; if (n) { const [t, x, y] = n.split(','), key = t + S.kind; if (near.dataset.k !== key) { near.dataset.k = key; near.innerHTML = glyph(2, z) + `<span>${t.replace(/[<&]/g, '')}</span>`; } near.style.left = Math.max(r.left + 118, Math.min(r.right - 62, r.left + x * k)) + 'px'; near.style.top = Math.max(r.top + 46, r.top + (+y - 6) * k) + 'px'; }
    const h = S.ui || performance.now() - W.at > 900 ? (S.list.length ? [[yes(), 'Select'], [no(), 'Back']] : [['stick', 'Pointer'], [yes(), 'Select'], [no(), 'Back']]) : performance.now() < S.hint && !/^Go,/.test(S.near || '') ? [['stick', 'Move'], [0, 'Jump'], [2, 'Interact'], [3, 'Map'], [4, 'Items'], [8, 'Wardrobe'], [9, 'Pause']] : null, key = h && S.kind + JSON.stringify(h); hint.hidden = !h; if (h && hint.dataset.k !== key) { hint.dataset.k = key; hint.innerHTML = h.map(([i, t]) => `<span>${glyph(i, z)}${t}</span>`).join(''); }
  }
  const use = (v) => { if (S.on === v) return; S.on = v; if (v) S.hint = performance.now() + 9000; else drop(); draw(); };
  for (const t of ['pointerdown', 'pointermove', 'touchstart']) addEventListener(t, (e) => { if (e.isTrusted && (t !== 'pointermove' || Math.abs(e.movementX) + Math.abs(e.movementY) > 3) && performance.now() - S.seen > 700) use(false); }, { capture: true, passive: true });
  addEventListener('gamepadconnected', (e) => { S.kind = kindOf(e.gamepad.id); });
  if (XBOX) {
    addEventListener('wheel', (e) => { const n = Math.hypot(e.deltaX, e.deltaY) || 1; walk = { x: e.deltaX / n, y: e.deltaY / n, until: performance.now() + 170 }; }, { capture: true, passive: true });
    for (const t of ['keydown', 'keyup']) addEventListener(t, (e) => { if (!/^Arrow/.test(e.key)) return; t === 'keydown' ? keys.add(e.key) : keys.delete(e.key); e.preventDefault(); e.stopImmediatePropagation(); }, true); addEventListener('blur', () => keys.clear());
    addEventListener('contextmenu', (e) => e.preventDefault(), true);
  }
  const near0 = () => { if (S.near || S.hint) { S.near = ''; S.hint = 0; draw(); } };
  function step(t) {
    requestAnimationFrame(step); const dt = Math.min(3, (t - last) / 16.7); last = t; let g = null; for (const p of navigator.getGamepads?.() || []) if (p && p.connected && p.buttons.length > 9 && (!g || p.timestamp > g.timestamp)) g = p;
    const b = (i) => !!g?.buttons[i]?.pressed, hit = (i) => b(i) && !was[i], stick = (i) => { const x = g?.axes[i] || 0, y = g?.axes[i + 1] || 0, q = Math.hypot(x, y); if (q < .2) return [0, 0]; const m = Math.min(1, (q - .2) / .7) / q; return [x * m, y * m]; };
    let [lx, ly] = stick(0); const [rx, ry] = stick(2); if (b(14)) lx = -1; if (b(15)) lx = 1; if (b(12)) ly = -1; if (b(13)) ly = 1; if (t < walk.until) { lx = walk.x; ly = walk.y; } if (keys.has('ArrowLeft')) lx = -1; if (keys.has('ArrowRight')) lx = 1; if (keys.has('ArrowUp')) ly = -1; if (keys.has('ArrowDown')) ly = 1;
    if (lx || ly || rx || ry || g?.buttons.some((x) => x.pressed)) { S.seen = t; if (g) S.kind = kindOf(g.id); use(true); if (parent !== window) parent.padSeen?.(); } if (!S.on) { was = g ? g.buttons.map((x) => x.pressed) : []; return; }
    if (document.querySelector('.closet,.sheet')) { S.x = S.y = S.a = 0; was = g ? g.buttons.map((x) => x.pressed) : []; return; }
    if (window.popFighting?.()) { S.x = lx; S.y = 0; S.a = b(0) || ly < -.75; S.use = 0; near0(); const n = S.kind === 'nin'; if (hit(n ? 3 : 2)) popFightHit('p'); if (hit(n ? 2 : 3)) popFightHit('k'); if (hit(1)) popFightHit('x'); popFightBlock('pad', b(4) || b(5) || b(6) || b(7)); if (hit(9)) window.popMenu?.(); was = g ? g.buttons.map((x) => x.pressed) : []; return; } window.popFightBlock?.('pad', 0);
    const aim = (x, y) => { cur.at = t; const f = (v) => v * (4 + 12 * Math.abs(v)) * dt; send('pointermove', cur.x + f(x), cur.y + f(y)); }, aimed = t - cur.at < 2500, right = W.left + W.wide - 640;
    if (!busy) {
      if (rx || ry) aim(rx, ry);
      if (S.ui || W.busy || t - W.at > 700) {                       /* something to choose from, or a screen without the character */
        S.x = S.y = S.a = 0; const l = S.list, q = l[S.pick];
        if (l.length && !aimed) {
          const dx = Math.abs(lx) > .5 ? Math.sign(lx) : 0, dy = Math.abs(ly) > .5 ? Math.sign(ly) : 0; if (!dx && !dy) S.next = 0;
          if (q && (dx || dy) && t > S.next) { S.next = t + (S.next ? 170 : 330); let best = -1, bd = 1e9; l.forEach((e, i) => { if (i === S.pick) return; const ax = e.cx - q.cx, ay = e.cy - q.cy, along = dx && Math.abs(lx) >= Math.abs(ly) ? ax * dx : ay * dy, off = dx && Math.abs(lx) >= Math.abs(ly) ? Math.abs(ay) : Math.abs(ax); if (along < 6) return; const d = along + off * 2.2; if (d < bd) { bd = d; best = i; } }); if (best >= 0) { S.pick = best; draw(); } }
          if (hit(yes()) && q) click(q.cx, q.cy);
        } else { if ((lx || ly) && !l.length) aim(lx, ly); if (hit(yes()) || hit(7)) click(cur.x, cur.y); }
        if (hit(8) && !S.ui && !W.busy) window.popWear?.(); if (hit(no())) { if (W.busy) popB(); else if (S.ui) S.use = 0, click(W.x, W.y + 18); } if (hit(9) && W.busy) click(W.left + W.wide / 2, 240);
      } else if (window.popSkating?.() || window.popFighting?.()) { S.x = window.popSkating?.() ? 0 : lx; S.y = 0; S.a = window.popSkating?.() ? 0 : b(0); S.use = 0; if (hit(8) && !window.popFighting?.()) window.popBoards?.(); if (hit(9)) window.popMenu?.();   /* on the board or in a fight the other buttons have their own work */
      } else {
        S.x = lx; S.y = Math.abs(ly) > .55 ? ly : 0; S.a = b(0); if (aimed && (hit(7) || hit(2))) click(cur.x, cur.y); else if (hit(2) || (S.kind === 'nin' && hit(1))) S.use = 1;
        if (hit(4)) click(right + 516, 22); if (hit(5)) click(right + 562, 22); if (hit(3)) window.popMap ? window.popMap() : click(right + 612, 24); if (hit(8)) window.popWear?.(); if (hit(9)) window.popMenu?.();
      }
    }
    if (S.hint && t > S.hint) { S.hint = 0; draw(); }
    if (g) was = g.buttons.map((x) => x.pressed); else was = [];
  }
  requestAnimationFrame(step);
})();
/* A scene change is a new page. As a plain "replace" it leaves no trail, so that Back (B on an Xbox) does not walk back through old scenes */
{ const old = HTMLFormElement.prototype.submit; HTMLFormElement.prototype.submit = function () { const u = new URL(this.action || location.href, location.href); if (u.origin === location.origin && /base\.php$/.test(u.pathname) && (!this.target || this.target === '_self')) { const q = new URLSearchParams([...new FormData(this)].filter(([k]) => /^(room|island|startup_path)$/.test(k))); const go = () => location.replace('/base.php?' + q), room = q.get('room') || 'Home'; setTimeout(() => { if (window.popSoft?.(q.get('island') || 'Early', room, q.get('startup_path') || 'gameplay')) return; go(); }, 0); } else old.call(this); }; }
