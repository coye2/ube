/* Edge on Xbox. It gives a page the controller only after the player picks "Use game controls"; until then the left stick is a mouse, A a click, B is Back, the D-pad arrow keys and the right stick scrolls.
   A page cannot change that. So those are turned back into a controller here: the mouse is locked (no cursor, only its movement), and movement, clicks, scrolling, arrows and Back become the sticks and buttons of
   a made-up gamepad that navigator.getGamepads() hands out. The game, menus, skating and fights all read that, and know nothing of it. As soon as the real controller speaks, it takes over.
   This runs in the outer page, which stays while scenes come and go; the game's page inside borrows the same pad. */
(() => {
  const now = () => performance.now(), inside = parent !== window, dad = (() => { try { return inside ? parent : null; } catch { return null; } })();
  const real = navigator.getGamepads?.bind(navigator);
  function install(X) {
    try { if ('gamepadInputEmulation' in navigator) navigator.gamepadInputEmulation = 'gamepad'; } catch {}
    try { Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => { const l = [...(real?.() || [])].filter(Boolean); X.seen(l); return X.raw || !X.on() ? l : [X.pad()]; } }); } catch {}
    /* holding Menu opens the browser's own menu with "Use game controls" in it: nothing on the page may cancel that (the Flash player does) */
    addEventListener('contextmenu', (e) => { e.stopImmediatePropagation(); X.menu(); }, true);
    for (const t of ['keydown', 'keyup']) addEventListener(t, (e) => { if (X.key(e.key, e.keyCode, t === 'keydown', e.repeat)) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
    addEventListener('pointerdown', (e) => { if (e.isTrusted && e.button === 0) X.click(); }, true);
  }
  if (dad?.popX) { window.popX = dad.popX; return install(dad.popX); }
  if (inside) return;
  window.popXbox = (frame) => {
    const doc = document.documentElement, V = { id: 'Xbox cursor', index: 0, connected: true, mapping: 'standard', timestamp: 0, axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })) };
    const X = { raw: false, playing: false }, G = () => { try { return frame()?.contentWindow; } catch { return null; } }, locked = () => document.pointerLockElement === doc;
    let held = 0, heldAt = 0, bad = false, away = 0, rawAt = -1e9, moved = 0, clicks = 0, last = 0, gap = 20, top = .5, stick = { x: 0, y: 0, until: 0 }, pan = { x: 0, y: 0, until: 0, was: '' }, down = -1; const until = new Map(), trail = [];
    const set = (i, v) => { V.buttons[i].pressed = V.buttons[i].touched = v; V.buttons[i].value = v ? 1 : 0; }, seen = new Map(), tap = (i, ms = 130) => { set(i, true); until.set(i, now() + ms); /* on a slow picture a press must not be over before the game has looked */ seen.set(i, 0); const f = () => { const n = seen.get(i) + 1; seen.set(i, n); if (n < 3) requestAnimationFrame(f); }; requestAnimationFrame(f); };
    const place = () => { const g = G(); try { return !g ? 'menu' : g.popFighting?.() ? 'fight' : g.popSkating?.() ? 'skate' : g.document.querySelector('.closet,.sheet') || !g.popPlain?.() ? 'menu' : 'walk'; } catch { return 'menu'; } };
    X.on = () => locked() || now() < away; X.cursor = () => X.playing && !X.raw && X.on();
    X.pad = () => { const t = now(); for (const [i, u] of until) if (t > u && ((seen.get(i) ?? 3) >= 3 || t > u + 900)) { until.delete(i); seen.delete(i); set(i, false); } const s = t < stick.until, p = t < pan.until; if (!p) pan.was = ''; V.axes = [s ? stick.x : 0, s ? stick.y : 0, p ? pan.x : 0, p ? pan.y : 0]; V.timestamp = t; return V; };
    X.seen = (l) => { const p = l.find((g) => g.connected && (g.buttons.some((b) => b.pressed) || g.axes.slice(0, 4).some((a) => Math.abs(a) > .5))); if (!p) return; rawAt = now(); if (!X.raw) { X.raw = true; free(); card(''); if (X.playing) { X.buzz(.5, 160); say('The whole controller works now.', 2600); } } };
    const free = () => { if (locked()) document.exitPointerLock(); for (let i = 0; i < 17; i++) set(i, false); down = -1; stick.until = pan.until = 0; };
    const grab = () => { if (X.raw || bad || !X.playing || locked() || !doc.requestPointerLock) return; try { Promise.resolve(doc.requestPointerLock()).catch((e) => { if (/NotSupported/.test(e?.name)) bad = true; }); } catch { bad = true; } };
    X.click = () => { if (X.playing && now() - rawAt > 900) { if (X.raw && !locked()) X.raw = false; grab(); } };
    X.menu = () => { if (locked()) free(); };                       /* the browser's menu needs its cursor back */
    const awake = () => { if (X.playing && !document.hidden) navigator.wakeLock?.request('screen').catch(() => {}); }; document.addEventListener('visibilitychange', awake); X.start = () => { X.playing = true; awake(); grab(); setTimeout(() => { if (!X.raw) tips(); }, 900); }; X.stop = () => { X.playing = false; free(); card(''); };
    X.back = () => { if (!X.cursor()) return false; tap(place() === 'walk' ? 9 : 1); return true; };
    X.buzz = (k, ms) => { if (X.raw) for (const g of real?.() || []) g?.vibrationActuator?.playEffect?.('dual-rumble', { duration: ms, strongMagnitude: k, weakMagnitude: k * .7 })?.catch?.(() => {}); };
    const ARROW = { ArrowUp: 12, ArrowDown: 13, ArrowLeft: 14, ArrowRight: 15 }, QUICK = { ArrowUp: 3, ArrowDown: 4, ArrowLeft: 8, ArrowRight: 9 }, CODE = { 195: 0, 196: 1, 197: 2, 198: 3, 199: 5, 200: 4, 201: 6, 202: 7, 203: 12, 204: 13, 205: 14, 206: 15, 207: 9, 208: 8, 209: 10, 210: 11 };
    X.key = (k, c, on, again) => {
      if (X.raw || !X.playing) return false; let i = CODE[c]; if (i === undefined && locked() && k in ARROW) { if (place() === 'walk' || held) { if (on && !again) { clearTimeout(held); heldAt = now(); held = setTimeout(() => { held = 0; tap(6); }, 420); } else if (!on && held) { clearTimeout(held); held = 0; tap(now() - heldAt > 420 ? 6 : QUICK[k]); } return true; } i = ARROW[k]; }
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
    window.popX = X; install(X); return X;
  };
})();
