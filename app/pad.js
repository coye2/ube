/* Controllers. The game knows only a mouse, so a controller becomes one: the left stick holds the mouse button down beside the character (that is how one walks here), A above it (a jump).
   On menus, maps and popups the stick moves the game's own pointer and A clicks. Edge on Xbox gives a page the controller only in its "game controls" mode; without it the browser's own
   cursor works, and there the right stick (it arrives as scrolling) and the D-pad (arrow keys) walk too. The game says where the character is: popAt, called by widening in fix.js. */
(() => {
  const XBOX = (/Xbox/i.test(navigator.userAgent) || localStorage.getItem('popXbox') === '1'), W = { x: 0, y: 0, left: 0, wide: 640, at: -1e9, busy: false }, cur = { x: 400, y: 240, at: -1e9 }; let held = false, was = [], walk = { x: 0, y: 0, until: 0 }, keys = new Set(), last = 0, busy = false;
  window.popAt = (x, y, left, wide, popup, paused) => { if (typeof x !== 'number' || x !== x) return; W.x = x; W.y = y; W.left = left || 0; W.wide = wide || 640; W.busy = !!popup || !!paused; W.at = performance.now(); };
  const movie = () => document.getElementById('game'), canvas = () => movie()?.player?.shadowRoot?.querySelector('canvas');
  function send(kind, x, y) { const c = canvas(), m = movie(); if (!c) return; const r = c.getBoundingClientRect(), k = r.width / m.width; cur.x = Math.max(2, Math.min(m.width - 2, x)); cur.y = Math.max(2, Math.min(m.height - 2, y));
    c.dispatchEvent(new PointerEvent(kind, { bubbles: true, composed: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: kind === 'pointermove' ? -1 : 0, buttons: kind === 'pointerup' ? 0 : held || kind === 'pointerdown' ? 1 : 0, clientX: r.left + cur.x * k, clientY: r.top + cur.y * k })); }
  const hold = (x, y) => { send('pointermove', x, y); if (!held) { held = true; send('pointerdown', x, y); } }, drop = (x = cur.x, y = cur.y) => { if (!held) return; send('pointermove', x, y); held = false; send('pointerup', x, y); };
  function click(x, y) { if (busy) return; busy = true; drop(); send('pointermove', x, y); const wait = (ms, f) => setTimeout(() => requestAnimationFrame(f), ms); wait(110, () => { held = true; send('pointerdown', x, y); wait(130, () => { held = false; send('pointerup', x, y); wait(60, () => { busy = false; }); }); }); }
  window.popB = () => { if (W.busy) click(W.left + (W.wide - 640) / 2 + 601, 16); };
  if (XBOX) {
    addEventListener('wheel', (e) => { const n = Math.hypot(e.deltaX, e.deltaY) || 1; walk = { x: e.deltaX / n, y: e.deltaY / n, until: performance.now() + 170 }; }, { capture: true, passive: true });
    for (const t of ['keydown', 'keyup']) addEventListener(t, (e) => { if (!/^Arrow/.test(e.key)) return; t === 'keydown' ? keys.add(e.key) : keys.delete(e.key); e.preventDefault(); e.stopImmediatePropagation(); }, true); addEventListener('blur', () => keys.clear());
    addEventListener('contextmenu', (e) => e.preventDefault(), true);
  }
  function step(t) {
    requestAnimationFrame(step); const dt = Math.min(3, (t - last) / 16.7); last = t; let g = null; for (const p of navigator.getGamepads?.() || []) if (p && p.connected && p.buttons.length > 9) { g = p; break; }
    const b = (i) => !!g?.buttons[i]?.pressed, hit = (i) => b(i) && !was[i], stick = (i) => { const x = g?.axes[i] || 0, y = g?.axes[i + 1] || 0, q = Math.hypot(x, y); if (q < .2) return [0, 0]; const m = Math.min(1, (q - .2) / .7) / q; return [x * m, y * m]; };
    let [lx, ly] = stick(0); const [rx, ry] = stick(2); if (b(14)) lx = -1; if (b(15)) lx = 1; if (b(12)) ly = -1; if (b(13)) ly = 1; if (t < walk.until) { lx = walk.x; ly = walk.y; } if (keys.has('ArrowLeft')) lx = -1; if (keys.has('ArrowRight')) lx = 1; if (keys.has('ArrowUp')) ly = -1; if (keys.has('ArrowDown')) ly = 1;
    const menu = document.getElementById('wear'); if (menu && g) {      /* the wardrobe: stick or D-pad goes from button to button, A takes, B closes */
      const l = [...menu.querySelectorAll('button')], q = l.indexOf(document.activeElement), dir = Math.abs(lx) > .5 ? Math.sign(lx) : 0, down = Math.abs(ly) > .5 ? Math.sign(ly) : 0;
      if ((dir || down) && t > (menu.next || 0)) { menu.next = t + 190; let to = q + dir; if (down && q >= 0) { const r = l[q].getBoundingClientRect(), far = (x) => { const e = x.getBoundingClientRect(); return (e.top - r.top) * down < 8 ? 1e9 : Math.abs(e.top - r.top) * 4 + Math.abs(e.left - r.left); }; to = l.reduce((m, x, i) => far(x) < far(l[m]) ? i : m, q); } l[Math.max(0, Math.min(l.length - 1, to))]?.focus(); }
      if (hit(0)) document.activeElement?.click?.(); if (hit(1)) popWearClose(); was = g.buttons.map((x) => x.pressed); return; }
    const world = t - W.at < 400 && !W.busy, aim = (x, y) => { cur.at = t; const f = (v) => v * (4 + 12 * Math.abs(v)) * dt; send('pointermove', cur.x + f(x), cur.y + f(y)); };
    if (!busy) {
      if (rx || ry) { if (!lx && !ly) drop(); aim(rx, ry); }
      const aimed = t - cur.at < 2500;
      if (!world) { if (lx || ly) aim(lx, ly); if (g) { if (b(0) || b(7)) { if (!held && (hit(0) || hit(7))) hold(cur.x, cur.y); } else if (was[0] || was[7]) drop(); } }
      else if (aimed && !lx && !ly) { if (hit(0) || hit(7) || hit(2)) { click(cur.x, cur.y); cur.at = t; } }
      else if (Math.abs(lx) > .15 || Math.abs(ly) > .5 || b(0)) { const up = b(0) || ly < -.55, down = ly > .6; if (!held) hold(W.x, W.y + 18);   /* pressed at the feet and level with them: not on a door or a person, that would be a click on it */
        hold(W.x + (Math.abs(lx) > .15 ? Math.sign(lx) * (70 + 230 * Math.abs(lx)) : 0), W.y + (up ? -230 : down ? 170 : 18)); }
      else if (held) drop(W.x, W.y + 18);
      if (world) { const right = W.left + W.wide - 640; if (hit(2) && !aimed) click(W.x, W.y - 60); if (hit(4)) click(right + 516, 22); if (hit(5)) click(right + 562, 22); if (hit(3) || hit(8)) click(right + 612, 24); if (hit(9)) click(W.left + 14, 14); }
      else { if (hit(1)) popB(); if (hit(9) && W.busy) click(W.left + W.wide / 2, 240); }
    }
    if (g) { was = g.buttons.map((x) => x.pressed); if (was.some(Boolean) || lx || ly) parent !== window && parent.padSeen?.(); }
  }
  requestAnimationFrame(step);
})();
/* A scene change is a new page. As a plain "replace" it leaves no trail, so that Back (B on an Xbox) does not walk back through old scenes */
{ const old = HTMLFormElement.prototype.submit; HTMLFormElement.prototype.submit = function () { const u = new URL(this.action || location.href, location.href); if (u.origin === location.origin && /base\.php$/.test(u.pathname) && (!this.target || this.target === '_self')) { const q = new URLSearchParams([...new FormData(this)].filter(([k]) => /^(room|island|startup_path)$/.test(k))); const go = () => location.replace('/base.php?' + q), room = q.get('room') || 'Home'; setTimeout(() => { if (window.popSoft?.(q.get('island') || 'Early', room, q.get('startup_path') || 'gameplay')) return; go(); }, 0); } else old.call(this); }; }
