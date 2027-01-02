/* Edge on Xbox. It gives a page the controller only after the player picks "Use game controls"; until then the left stick is a mouse, A a click, B is Back, the D-pad arrow keys and the right stick scrolls.
   A page cannot change that. So those are turned back into a controller here: the mouse is locked (no cursor, only its movement), and movement, clicks, scrolling, arrows and Back become the sticks and buttons of
   a made-up gamepad that navigator.getGamepads() hands out. The game, menus, skating and fights all read that, and know nothing of it. As soon as the real controller speaks, it takes over.
   B and the bumpers are the browser's too: B leaves full screen or goes a page back, LB goes back, RB forward. The page keeps a row of entries of its own in the history and always stands in the middle of it,
   so that a step either way stays here and says which button it was. Holding Menu turns game controls off, and so does loading the page again: the game asks for neither.
   This runs in the outer page, which stays while scenes come and go; the game's page inside borrows the same pad. */
/* Steady hands, the same in every menu and in the game.
   dir: one direction at a time, and it stays that way until the stick is let go, so rolling the thumb is not a second move; what was held when a page opened does not count on that page.
   held: the triggers count from a third of the way in until they are nearly let go, and View and Menu together are a slip of the browser.
   push: a stick that is let go swings past the middle, and that is not turning round */
globalThis.PopSteady = () => {
  const q = { x: 0, y: 0, stick: '', wait: false, page: null, side: 0, at: -1e9, t: [0, 0], runs: 0, next: 0, was: '' };
  q.dir = (g, page) => {
    const b = (k) => !!g?.buttons[k]?.pressed, x = g?.axes[0] || 0, y = g?.axes[1] || 0, ax = Math.abs(x), ay = Math.abs(y); if (page !== q.page) { q.page = page; if (q.x || q.y || Math.max(ax, ay) > .45 || b(12) || b(13) || b(14) || b(15)) q.wait = true; }
    let dx = (b(15) ? 1 : 0) - (b(14) ? 1 : 0), dy = (b(13) ? 1 : 0) - (b(12) ? 1 : 0); if (dx && dy) { if (q.x) dy = 0; else dx = 0; }
    if (!dx && !dy) { const on = q.stick; if (on === 'x' && ax > .34 && ay < ax + .3) dx = Math.sign(x); else if (on === 'y' && ay > .34 && ax < ay + .3) dy = Math.sign(y); else if (Math.max(ax, ay) > .56 && Math.abs(ax - ay) > .14) { if (ax > ay) { dx = Math.sign(x); q.stick = 'x'; } else { dy = Math.sign(y); q.stick = 'y'; } } else q.stick = ''; }
    if (q.wait) { if (!dx && !dy && Math.max(ax, ay) < .4) q.wait = false; dx = dy = 0; } q.x = dx; q.y = dy; return [dx, dy];
  };
  /* true when a held direction moves on: once, a pause, then faster */
  q.go = (dx, dy, t) => { const k = dx + ',' + dy; if (!dx && !dy) { q.was = ''; return false; } if (k === q.was && t < q.next) return false; q.runs = k === q.was ? q.runs + 1 : 0; q.was = k; q.next = t + (!q.runs ? 360 : q.runs > 7 ? 80 : 130); return true; };
  q.held = (g) => { if (!g) return []; const l = g.buttons.map((b, k) => { if (k !== 6 && k !== 7) return b.pressed; const v = b.value || (b.pressed ? 1 : 0), on = v > (q.t[k - 6] ? .17 : .32); q.t[k - 6] = on ? 1 : 0; return on; }); if (l[8] && l[9]) l[8] = l[9] = false; return l; };
  q.push = (x, t) => { if (Math.abs(x) > .55) { q.side = Math.sign(x); q.at = t; } else if (x && Math.sign(x) !== q.side && t - q.at < 110) return 0; return x; };
  return q;
};
/* with game controls on, Edge still sends part of it a second time: the D-pad as arrow keys, A as Enter or a click, the stick as the pointer */
const popAlive = (real) => { let at = -1e9; const old = new Map(); return () => { const t = performance.now(); let l = []; try { l = [...(real?.() || [])]; } catch {} for (const p of l) { if (!p?.connected) continue; const was = old.get(p.index), on = p.buttons.some((b) => b.pressed || b.value > .04) || p.axes.some((a) => Math.abs(a) > .06); if (on || was !== undefined && was !== p.timestamp) at = t; old.set(p.index, p.timestamp); } return t - at < 1500; }; };
/* the game's page and the page around it share one answer */
const dadAlive = () => { try { return parent !== window && parent.popIsAlive || null; } catch { return null; } };
const popEcho = (k, c) => c >= 195 && c <= 218 || /^(Arrow|Enter$|Tab$|Gamepad|Page|Home$|End$|Unidentified| $)/.test(k || '');
/* careful mode: a console on which a flight never arrived gets the plain layer from before the bumpers and full screen were kept in; it asks the least of the browser */
window.popOldPad = (() => { try { if (parent !== window) return !!parent.popOldPad; return localStorage.getItem('popFlight') === '1' || localStorage.getItem('popSafe') === '1'; } catch { return false; } })(); if (window.popOldPad && parent === window) try { localStorage.setItem('popSafe', '1'); localStorage.removeItem('popFlight'); } catch {}
if (window.popOldPad) (() => {
  const now = () => performance.now(), inside = parent !== window, dad = (() => { try { return inside ? parent : null; } catch { return null; } })();
  const real = navigator.getGamepads?.bind(navigator), alive = (dadAlive() || popAlive(real));
  function install(X) {
    try { if ('gamepadInputEmulation' in navigator) navigator.gamepadInputEmulation = 'gamepad'; } catch {}
    try { Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => { const l = [...(real?.() || [])].filter(Boolean); alive(); X.seen(l); return X.raw || !X.on() ? l : [X.pad()]; } }); } catch {}
    /* holding Menu opens the browser's own menu with "Use game controls" in it: nothing on the page may cancel that (the Flash player does) */
    addEventListener('contextmenu', (e) => { e.stopImmediatePropagation(); X.menu(); }, true);
    for (const t of ['keydown', 'keyup']) addEventListener(t, (e) => { if (X.key(e.key, e.keyCode, t === 'keydown', e.repeat)) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
    addEventListener('pointerdown', (e) => { if (e.isTrusted && e.button === 0) X.click(); }, true);
  }
  if (dad?.popX) { window.popX = dad.popX; return install(dad.popX); }
  if (inside) return;
  window.popXbox = (frame) => {
    const doc = document.documentElement, V = { id: 'Xbox cursor', index: 0, connected: true, mapping: 'standard', timestamp: 0, axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })) };
    const X = { raw: false, playing: false, safe: true, old: true }, G = () => { try { return frame()?.contentWindow; } catch { return null; } }, locked = () => document.pointerLockElement === doc;
    let held = 0, heldAt = 0, bad = false, away = 0, rawAt = -1e9, moved = 0, clicks = 0, last = 0, gap = 20, top = .5, stick = { x: 0, y: 0, until: 0 }, pan = { x: 0, y: 0, until: 0, was: '' }, down = -1; const until = new Map(), trail = [];
    const set = (i, v) => { V.buttons[i].pressed = V.buttons[i].touched = v; V.buttons[i].value = v ? 1 : 0; }, seen = new Map(), tap = (i, ms = 130) => { set(i, true); until.set(i, now() + ms); /* on a slow picture a press must not be over before the game has looked */ seen.set(i, 0); const f = () => { const n = seen.get(i) + 1; seen.set(i, n); if (n < 3) requestAnimationFrame(f); }; requestAnimationFrame(f); };
    const place = () => { const g = G(); try { return !g ? 'menu' : g.popFighting?.() ? 'fight' : g.popSkating?.() ? 'skate' : g.document.querySelector('.loft.free') && !g.document.querySelector('.loft .ask,.closet:not(.loft)') ? 'walk' : g.document.querySelector('.closet,.sheet') || !g.popPlain?.() ? 'menu' : 'walk'; } catch { return 'menu'; } };
    X.on = () => locked() || now() < away; X.cursor = () => X.playing && !X.raw && X.on();
    X.pad = () => { const t = now(); for (const [i, u] of until) if (t > u && ((seen.get(i) ?? 3) >= 3 || t > u + 900)) { until.delete(i); seen.delete(i); set(i, false); } const s = t < stick.until, p = t < pan.until; if (!p) pan.was = ''; V.axes = [s ? stick.x : 0, s ? stick.y : 0, p ? pan.x : 0, p ? pan.y : 0]; V.timestamp = t; return V; };
    X.seen = (l) => { const p = l.find((g) => g.connected && (g.buttons.some((b) => b.pressed) || g.axes.slice(0, 4).some((a) => Math.abs(a) > .5))); if (!p) return; rawAt = now(); if (!X.raw) { X.raw = true; free(); card(''); if (X.playing) { X.buzz(.5, 160); say('The whole controller works now.', 2600); } } };
    const free = () => { if (locked()) document.exitPointerLock(); for (let i = 0; i < 17; i++) set(i, false); down = -1; stick.until = pan.until = 0; };
    const grab = () => { if (X.raw || bad || !X.playing || locked() || !doc.requestPointerLock) return; try { Promise.resolve(doc.requestPointerLock()).catch((e) => { if (/NotSupported/.test(e?.name)) bad = true; }); } catch { bad = true; } };
    X.click = () => { if (X.raw && alive()) return; if (X.playing && now() - rawAt > 900) { if (X.raw && !locked()) X.raw = false; grab(); } };
    X.menu = () => { if (locked()) free(); };                       /* the browser's menu needs its cursor back */
    const awake = () => { if (X.playing && !document.hidden) navigator.wakeLock?.request('screen').catch(() => {}); }; document.addEventListener('visibilitychange', awake); X.start = () => { X.playing = true; awake(); grab(); setTimeout(() => { if (!X.raw) tips(); }, 900); }; X.stop = () => { X.playing = false; free(); card(''); };
    X.back = () => { if (!X.cursor()) return false; tap(place() === 'walk' ? 9 : 1); return true; };
    X.buzz = (k, ms) => { if (X.raw) for (const g of real?.() || []) g?.vibrationActuator?.playEffect?.('dual-rumble', { duration: ms, strongMagnitude: k, weakMagnitude: k * .7 })?.catch?.(() => {}); };
    const ARROW = { ArrowUp: 12, ArrowDown: 13, ArrowLeft: 14, ArrowRight: 15 }, QUICK = { ArrowUp: 3, ArrowDown: 4, ArrowLeft: 8, ArrowRight: 9 }, CODE = { 195: 0, 196: 1, 197: 2, 198: 3, 199: 5, 200: 4, 201: 6, 202: 7, 203: 12, 204: 13, 205: 14, 206: 15, 207: 9, 208: 8, 209: 10, 210: 11 };
    X.key = (k, c, on, again) => {
      if (X.raw) return alive() && popEcho(k, c); if (!X.playing) return false; let i = CODE[c]; if (i === undefined && locked() && k in ARROW) { if (place() === 'walk' || held) { if (on && !again) { clearTimeout(held); heldAt = now(); held = setTimeout(() => { held = 0; tap(6); }, 420); } else if (!on && held) { clearTimeout(held); held = 0; tap(now() - heldAt > 420 ? 6 : QUICK[k]); } return true; } i = ARROW[k]; }
      if (i === undefined) return false; if (CODE[c] !== undefined) away = now() + 4000; until.delete(i); set(i, on); return true;
    };
    /* the left stick: how fast the hidden cursor goes, and which way. It stops when no movement has come for a few pictures */
    addEventListener('pointermove', (e) => { if (!locked() || !e.isTrusted) return; const t = now(), d = t - last; last = t; if (d < 120) gap += (d - gap) * .15; moved++; trail.push([t, e.movementX, e.movementY]); while (trail[0][0] < t - 70) trail.shift();
      let x = 0, y = 0; for (const [, a, b] of trail) { x += a; y += b; } const n = Math.hypot(x, y); if (n < 1.5) return; const v = n / Math.max(30, t - trail[0][0] + gap); top = Math.max(v, top * .995, .12); const m = Math.min(1, .35 + .9 * v / top); stick = { x: x / n * m, y: y / n * m, until: t + Math.min(150, Math.max(60, gap * 2.6)) }; }, true);
    addEventListener('pointerdown', (e) => { if (!locked() || !e.isTrusted || e.button) return; if (++clicks > 5 && !moved) { bad = true; free(); return; } const w = place(); down = w === 'fight' || w === 'walk' && G()?.popNearby?.() ? 2 : 0; until.delete(down); set(down, true); }, true);
    addEventListener('pointerup', (e) => { if (e.button || down < 0) return; set(down, true); until.set(down, now() + 50); down = -1; }, true);
    /* the right stick: the pointer when walking, moves of its own on a board and in a fight */
    const MOVE = { skate: { u: 2, d: 3, l: 4, r: 5 }, fight: { u: 4, d: 3, l: 1, r: 1 } };
    addEventListener('wheel', (e) => { if (!locked()) return; const n = Math.hypot(e.deltaX, e.deltaY); if (!n) return; const x = e.deltaX / n, y = e.deltaY / n, way = Math.abs(x) > Math.abs(y) ? x < 0 ? 'l' : 'r' : y < 0 ? 'u' : 'd', q = MOVE[place()]; if (q) { const i = q[way], long = i === 4 || i === 5 || i === 3 && place() === 'skate'; if (long) tap(i, 190); else if (pan.was !== way) tap(i); pan = { x: 0, y: 0, until: now() + 190, was: way }; } else pan = { x, y, until: now() + 150, was: way }; }, { capture: true, passive: true });
    document.addEventListener('pointerlockchange', () => { if (locked()) { moved = clicks = 0; tips(); } else free(); }); document.addEventListener('pointerlockerror', () => { clicks++; if (clicks > 4) bad = true; });
    /* a few words at the bottom, in the game's lettering */
    let el = null, hide = 0; const card = (h, ms = 0) => { clearTimeout(hide); if (!h) { if (el) el.hidden = true; return; } if (!el) { el = document.createElement('div'); el.id = 'popXcard'; const s = document.createElement('style'); s.textContent = '#popXcard{position:fixed;left:50%;top:max(14px,2.5vh);transform:translateX(-50%);z-index:60;pointer-events:none;background:#fff6e6;color:#1a0f2e;font:800 max(16px,2.4vh)/1.35 Grandstander,ui-rounded,system-ui,sans-serif;border-radius:.4em 1.1em .5em 1em;padding:.6em 1.2em .5em;max-width:88vw;text-align:center;animation:popXc .25s ease-out}#popXcard[hidden]{display:none}#popXcard i{font-style:normal;display:inline-grid;place-items:center;min-width:1.55em;height:1.55em;padding:0 .35em;box-sizing:border-box;border-radius:1em;background:#1a0f2e;color:#fff6e6;font-size:.86em;margin:0 .15em}#popXcard small{display:block;font-size:.84em;font-weight:650}@keyframes popXc{from{transform:translate(-50%,-140%)}}'; document.head.append(s); document.body.append(el); } el.innerHTML = h; el.hidden = false; if (ms) hide = setTimeout(() => { el.hidden = true; }, ms); };
    const say = card, MENU = '<small>For every button: hold <i>&#9776;</i> and choose Use game controls.</small>', tips = () => { if (X.raw || !X.playing) return; card(locked() ? 'Left stick walks <i>A</i> jump or use <i>B</i> menu<br>D-pad: map, items, wardrobe. Hold it to talk' + MENU : 'Press <i>A</i> once to start' + MENU, 9000); };
    /* View takes the controller away from the page in Edge, until the guide has been opened and closed */
    let lost = 0; setInterval(() => { if (X.playing && window.popAtHome) X.stop(); if (!X.playing || document.hidden) return; X.seen([...(real?.() || [])].filter(Boolean)); if (document.hasFocus()) { if (lost) card(''); lost = 0; } else if (++lost === 3) { try { window.focus(); G()?.focus(); } catch {} } else if (lost === 6) card('Press the Xbox button twice to get the controller back.'); }, 300);
    window.popIsAlive = alive; window.popX = X; install(X); return X;
  };
})();
/* everything else */
(() => {
  if (window.popOldPad) return;
  const now = () => performance.now(), inside = parent !== window, dad = (() => { try { return inside ? parent : null; } catch { return null; } })();
  const real = navigator.getGamepads?.bind(navigator), alive = (dadAlive() || popAlive(real));
  function install(X) {
    try { if ('gamepadInputEmulation' in navigator) navigator.gamepadInputEmulation = 'gamepad'; } catch {}
    try { Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => { const l = [...(real?.() || [])].filter(Boolean); alive(); X.seen(l); return X.raw || !X.on() ? l : [X.pad()]; } }); } catch {}
    /* holding Menu opens the browser's own menu with "Use game controls" in it: nothing on the page may cancel that (the Flash player does) */
    addEventListener('contextmenu', (e) => { e.stopImmediatePropagation(); X.menu(); }, true);
    for (const t of ['keydown', 'keyup']) addEventListener(t, (e) => { if (X.key(e.key, e.keyCode, t === 'keydown', e.repeat)) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
    /* everything the browser's cursor does belongs to the made-up controller while playing, locked or not */
    for (const t of ['pointermove', 'pointerdown', 'pointerup', 'pointercancel', 'wheel', 'mousemove', 'mousedown', 'mouseup', 'click', 'auxclick', 'dblclick', 'mouseover', 'pointerover']) addEventListener(t, (e) => { if (!e.isTrusted || !X.mouse(t, e)) return; if (t !== 'wheel') e.preventDefault(); e.stopImmediatePropagation(); }, { capture: true, passive: t === 'wheel' });
    const st = document.createElement('style'); st.textContent = '.popxc,.popxc *{cursor:none!important}'; document.documentElement.append(st); setInterval(() => { const c = X.cursor(); if (document.documentElement.classList.contains('popxc') !== c) document.documentElement.classList.toggle('popxc', c); }, 250);
  }
  if (dad?.popX) { window.popX = dad.popX; return install(dad.popX); }
  if (inside) return;
  window.popXbox = (frame) => {
    const doc = document.documentElement, V = { id: 'Xbox cursor', index: 0, connected: true, mapping: 'standard', timestamp: 0, axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })) };
    /* the last flight never arrived: this time without the tricks that go deep into the browser */
    const X = { raw: false, playing: false, safe: (() => { try { return localStorage.getItem('popFlight') === '1' || localStorage.getItem('popSafe') === '1'; } catch { return false; } })() }; if (X.safe) try { localStorage.setItem('popSafe', '1'); localStorage.removeItem('popFlight'); } catch {}
    const G = () => { try { return frame()?.contentWindow; } catch { return null; } }, locked = () => document.pointerLockElement === doc;
    let held = 0, heldAt = 0, bad = false, rawAt = -1e9, moved = 0, clicks = 0, last = 0, gap = 20, top = .5, stick = { x: 0, y: 0, until: 0 }, pan = { x: 0, y: 0, until: 0, was: '' }, down = -1; const until = new Map(), trail = [];
    const set = (i, v) => { V.buttons[i].pressed = V.buttons[i].touched = v; V.buttons[i].value = v ? 1 : 0; }, seen = new Map(), tap = (i, ms = 130) => { set(i, true); until.set(i, now() + ms); /* on a slow picture a press must not be over before the game has looked */ seen.set(i, 0); const f = () => { const n = seen.get(i) + 1; seen.set(i, n); if (n < 3) requestAnimationFrame(f); }; requestAnimationFrame(f); };
    const place = () => { const g = G(); try { return !g ? 'menu' : g.popFighting?.() ? 'fight' : g.popSkating?.() ? 'skate' : g.document.querySelector('.loft.free') && !g.document.querySelector('.loft .ask,.closet:not(.loft)') ? 'walk' : g.document.querySelector('.closet,.sheet') || !g.popPlain?.() ? 'menu' : 'walk'; } catch { return 'menu'; } };
    X.on = () => X.playing && !X.raw; X.cursor = X.on;
    X.pad = () => { const t = now(); for (const [i, u] of until) if (t > u && ((seen.get(i) ?? 3) >= 3 || t > u + 900)) { until.delete(i); seen.delete(i); set(i, false); } const s = t < stick.until, p = t < pan.until; if (!p) pan.was = ''; V.axes = [s ? stick.x : 0, s ? stick.y : 0, p ? pan.x : 0, p ? pan.y : 0]; V.timestamp = t; return V; };
    X.seen = (l) => { const p = l.find((g) => g.connected && (g.buttons.some((b) => b.pressed) || g.axes.slice(0, 4).some((a) => Math.abs(a) > .5))); if (!p) return; rawAt = now(); if (!X.raw) { X.raw = true; free(); card(''); if (X.playing) { X.buzz(.5, 160); if (!X.told) { X.told = 1; say('All buttons work now. Use <i>B</i> for the menu. Holding <i>&#9776;</i> turns this off again.', 5200); } } } };
    const free = () => { if (locked()) document.exitPointerLock(); for (let i = 0; i < 17; i++) set(i, false); down = -1; stick.until = pan.until = 0; };
    const grab = () => { if (X.safe || X.raw || bad || !X.playing || locked() || !doc.requestPointerLock) return; try { Promise.resolve(doc.requestPointerLock()).catch((e) => { if (/NotSupported/.test(e?.name)) bad = true; }); } catch { bad = true; } };
    /* Edge took game controls away (Menu held, a menu of its own, the guide): carry on with the cursor's movements at once, without a word */
    let strays = 0, strayAt = 0; const fall = (sure) => { if (!X.raw) return; if (alive()) { strays = 0; return; } const t = now(); if (t - strayAt > 400) strays = 0; if (!strays) X.since = t; strayAt = t; strays++; if (!sure && (strays < 8 || t - X.since < 450)) return; strays = 0; X.raw = false; }, full = () => { if (X.playing && !document.fullscreenElement && document.fullscreenEnabled) try { ours = now(); Promise.resolve(doc.requestFullscreen({ navigationUI: 'hide' })).then(keep, () => {}); } catch {} };
        const keep = () => {  }; let ours = -1e9, backAt = -1e9; document.addEventListener('fullscreenchange', () => { if (document.fullscreenElement) return keep(); if (X.cursor() && document.hasFocus() && now() - ours > 400 && now() - backAt > 400) X.back(); });
    X.mouse = (t, e) => { if (X.raw && alive()) return true;   /* the controller has already said it */ if (!X.playing) return false; if (X.raw) { if (t === 'pointermove' || t === 'pointerdown') fall(t === 'pointerdown'); if (X.raw) return false; } if (e.button === 3 || e.button === 4) { if (t === 'pointerdown' || t === 'mousedown' && now() - backAt > 300) { backAt = now(); tap(e.button === 3 ? 4 : 5); } return true; } if (t === 'pointermove') move(e); else if (t === 'pointerdown') press(e); else if (t === 'pointerup' || t === 'pointercancel') { lift(e); grab(); full(); } else if (t === 'wheel') wheel(e); return true; };
    /* the row of entries: always back to the middle */
    const MID = 8, st = () => history.state?.popRow; let homing = 0; const middle = () => { const s = st(); if (s !== undefined && s !== MID) { homing = now(); history.go(MID - s); } };
    X.row = () => { if (X.safe) return; try { if (st() === undefined) { for (let i = 0; i <= MID * 2; i++) history.pushState({ popRow: i }, ''); homing = now(); history.go(-MID); } else if (st() === MID && window.navigation && !navigation.canGoForward) { for (let i = MID + 1; i <= MID * 2; i++) history.pushState({ popRow: i }, ''); homing = now(); history.go(-MID); } } catch {} };
    addEventListener('popstate', () => { const s = st(); if (s === undefined) { history.go(MID + 1); X.back(); return; } if (s === MID) { homing = 0; return; } const more = homing && now() - homing < 400; middle(); if (more) return; backAt = now(); if (s > MID) { if (X.cursor()) tap(5); } else if (X.cursor() && document.fullscreenElement) tap(4); else X.back(); });
    X.menu = () => { if (locked()) free(); };                       /* the browser's menu needs its cursor back */
    const awake = () => { if (X.playing && !document.hidden) navigator.wakeLock?.request('screen').catch(() => {}); }; document.addEventListener('visibilitychange', awake); X.start = () => { X.playing = true; awake(); grab(); setTimeout(() => { if (!X.raw) tips(); }, 900); }; X.stop = () => { X.playing = false; free(); card(''); };
    X.back = () => { if (!X.playing) return false; backAt = now(); if (X.raw) return true; tap(1); return true; };
    X.buzz = (k, ms) => { if (X.raw) for (const g of real?.() || []) g?.vibrationActuator?.playEffect?.('dual-rumble', { duration: ms, strongMagnitude: k, weakMagnitude: k * .7 })?.catch?.(() => {}); };
    const ARROW = { ArrowUp: 12, ArrowDown: 13, ArrowLeft: 14, ArrowRight: 15 }, QUICK = { ArrowUp: 3, ArrowDown: 4, ArrowLeft: 8, ArrowRight: 9 }, CODE = { 195: 0, 196: 1, 197: 2, 198: 3, 199: 5, 200: 4, 201: 6, 202: 7, 203: 12, 204: 13, 205: 14, 206: 15, 207: 9, 208: 8, 209: 10, 210: 11 };
    X.key = (k, c, on, again) => {
      if (X.raw && alive() && popEcho(k, c)) return true; if (!X.playing) return false; const esc = k === 'Escape' || c === 27 || k === 'GoBack', hist = c === 166 || k === 'BrowserBack' ? 4 : c === 167 || k === 'BrowserForward' ? 5 : 0; if (esc || hist) { if (on && !again && !X.raw) { backAt = now(); tap(hist || 1); } return true; } if (X.raw) { if (on && k in ARROW && now() - rawAt > 500) fall(); else return CODE[c] !== undefined; } let i = CODE[c]; if (i === undefined && k in ARROW) { if (place() === 'walk' || held) { if (on && !again) { clearTimeout(held); heldAt = now(); held = setTimeout(() => { held = 0; tap(6); }, 420); } else if (!on && held) { clearTimeout(held); held = 0; tap(now() - heldAt > 420 ? 6 : QUICK[k]); } return true; } i = ARROW[k]; }
      if (i === undefined) return false; until.delete(i); set(i, on); return true;
    };
    /* the left stick: how fast the hidden cursor goes, and which way. It stops when no movement has come for a few pictures */
    const move = (e) => { const t = now(), d = t - last; last = t; if (d < 120) gap += (d - gap) * .15; moved++; trail.push([t, e.movementX, e.movementY]); while (trail[0][0] < t - 70) trail.shift();
      let x = 0, y = 0; for (const [, a, b] of trail) { x += a; y += b; } const n = Math.hypot(x, y); if (n < 1.5) return; const v = Math.min(3, n / Math.max(30, t - trail[0][0] + gap));   /* a cursor that jumps is no stick pushed hard */ top = Math.max(v, top * .995, .12); const m = Math.min(1, .35 + .9 * v / top); stick = { x: x / n * m, y: y / n * m, until: t + Math.min(150, Math.max(60, gap * 2.6)) }; };
    const press = (e) => { if (e.button) return; if (locked() && ++clicks > 5 && !moved) { bad = true; free(); return; } const w = place(); down = w === 'fight' || w === 'walk' && G()?.popNearby?.() ? 2 : 0; until.delete(down); set(down, true); }, lift = (e) => { if (e.button > 0 || down < 0) return; set(down, true); until.set(down, now() + 50); down = -1; };
    /* the right stick: the pointer when walking, moves of its own on a board and in a fight */
    const MOVE = { skate: { u: 2, d: 3, l: 4, r: 5 }, fight: { u: 4, d: 3, l: 1, r: 1 } };
    const wheel = (e) => { const n = Math.hypot(e.deltaX, e.deltaY); if (!n) return; const x = e.deltaX / n, y = e.deltaY / n, way = Math.abs(x) > Math.abs(y) ? x < 0 ? 'l' : 'r' : y < 0 ? 'u' : 'd', q = MOVE[place()]; if (q) { const i = q[way], long = i === 4 || i === 5 || i === 3 && place() === 'skate'; if (long) tap(i, 190); else if (pan.was !== way) tap(i); pan = { x: 0, y: 0, until: now() + 190, was: way }; } else pan = { x, y, until: now() + 150, was: way }; };
    document.addEventListener('pointerlockchange', () => { if (locked()) { moved = clicks = 0; tips(); } }); 
    /* a few words at the bottom, in the game's lettering */
    let el = null, hide = 0; const card = (h, ms = 0) => { clearTimeout(hide); if (!h) { if (el) el.hidden = true; return; } if (!el) { el = document.createElement('div'); el.id = 'popXcard'; const s = document.createElement('style'); s.textContent = '#popXcard{position:fixed;left:50%;top:max(14px,2.5vh);transform:translateX(-50%);z-index:60;pointer-events:none;background:#fff6e6;color:#1a0f2e;font:800 max(16px,2.4vh)/1.35 Grandstander,ui-rounded,system-ui,sans-serif;border-radius:.4em 1.1em .5em 1em;padding:.6em 1.2em .5em;max-width:88vw;text-align:center;animation:popXc .25s ease-out}#popXcard[hidden]{display:none}#popXcard i{font-style:normal;display:inline-grid;place-items:center;min-width:1.55em;height:1.55em;padding:0 .35em;box-sizing:border-box;border-radius:1em;background:#1a0f2e;color:#fff6e6;font-size:.86em;margin:0 .15em}#popXcard small{display:block;font-size:.84em;font-weight:650}@keyframes popXc{from{transform:translate(-50%,-140%)}}'; document.head.append(s); document.body.append(el); } el.innerHTML = h; el.hidden = false; if (ms) hide = setTimeout(() => { el.hidden = true; }, ms); };
    const say = card, MENU = '<small>For every button: hold <i>&#9776;</i> and choose Use game controls. After that, do not hold it again.</small>', tips = () => { if (X.raw || !X.playing) return; card('Left stick walks <i>A</i> jump or use <i>B</i> menu<br>D-pad: map, items, wardrobe. Hold it to talk' + MENU, 9000); };
    /* View takes the controller away from the page in Edge, until the guide has been opened and closed */
    let lost = 0; setInterval(() => { if (X.playing && window.popAtHome) X.stop(); if (!X.playing || document.hidden) return; if (place() === 'walk') X.row(); X.seen([...(real?.() || [])].filter(Boolean)); if (document.hasFocus()) { if (lost) card(''); lost = 0; } else if (++lost === 3) { try { window.focus(); if (!X.raw) G()?.focus(); } catch {} } else if (lost === 6) card('Press the Xbox button twice to get the controller back.'); }, 300);
    window.popIsAlive = alive; window.popX = X; install(X); return X;
  };
})();
