/* runs before the game's own page: Flash through Ruffle, addresses of the old site to this device, and the picture as large as the window */
const XBOX = (/Xbox/i.test(navigator.userAgent) || localStorage.getItem('popXbox') === '1'), PHONE = !XBOX && matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches; if (!/charLazyLoad=/.test(document.cookie)) document.cookie = 'charLazyLoad=1;expires=' + new Date(Date.now() + 3e11).toUTCString() + ';path=/';   /* start a scene without waiting for every outfit */
window.RufflePlayer = { config: { publicPath: '/app/ruffle/', polyfills: false, autoplay: 'on', unmuteOverlay: 'hidden', splashScreen: false, letterbox: 'off', quality: PHONE || XBOX ? 'medium' : 'high', contextMenu: 'off', allowNetworking: 'all', allowScriptAccess: true, openUrlMode: 'allow', warnOnUnsupportedContent: false, maxExecutionDuration: 60, logLevel: 'error', preferredRenderer: localStorage.getItem('popDraw') || null, 
  urlRewriteRules: [[/^https?:\/\/(?:[\w-]+\.)*poptropica\.com(?::\d+)?\/?(.*)$/i, location.origin + '/$1']] } };
{ let n = 0; for (const k of ['warn', 'error']) { const o = console[k].bind(console); console[k] = (...a) => { o(...a); if (n++ < 60) fetch('/app/log', { method: 'POST', body: k + ': ' + a.map(String).join(' ') }).catch(() => {}); }; } }
/* <pop-movie> stands in for the old plugin's <embed>: same attributes, plays through Ruffle, passes calls on. The picture is drawn at window size:
   the movie keeps its own measurements, the browser scales it by k, and Ruffle is told of k times as many pixels, so it stays sharp. */
/* sharp = most pixels per point. A device that cannot keep up gets a little less the next time, see the speed note below */
let sharp = PHONE ? 1.7 : XBOX ? 2 : 9; try { const [n, at] = JSON.parse(localStorage.getItem('popSharp') || '[]'); if (n && Date.now() - at < 3e8) sharp = Math.min(sharp, n); } catch {}
let k = 1; const real = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio'), ratio = () => real.get.call(window); Object.defineProperty(window, 'devicePixelRatio', { configurable: true, get: () => Math.min(ratio() * k, sharp) });
const movies = () => [...document.querySelectorAll('pop-movie')].filter((m) => !m.hidden);
/* wide: the game itself shows more of the island, as wide as the screen (see widening in fix.js). Off: the old blue frame, with its travel, friends and home buttons */
let wide = true; try { wide = localStorage.getItem('popWide') !== '0'; } catch {}
window.popWideFor = () => { const r = PHONE ? Math.max(innerWidth, innerHeight) / Math.min(innerWidth, innerHeight) : innerWidth / innerHeight; return wide && r > 1.38 ? Math.min(1120, Math.round(480 * r)) : 0; };
window.popIsWide = () => popWideFor() > 0; window.popWide = (on = !wide) => { localStorage.setItem('popWide', on ? '1' : '0'); location.reload(); };
function layout() {
  const l = movies(); if (!l.length) return; const w = Math.max(...l.map((m) => m.width)), h = l.reduce((a, m) => a + m.height, 0); k = Math.min(innerWidth / w, innerHeight / h) || 1; let y = (innerHeight - h * k) / 2;
  for (const m of l) { m.style.cssText = `position:absolute;display:block;overflow:hidden;transform-origin:0 0;width:${m.width}px;height:${m.height}px;left:${(innerWidth - m.width * k) / 2}px;top:${y}px;transform:scale(${k})`; y += m.height * k; }
  if (parent !== window) parent.scene?.(false, wide);
}
/* where a finger or the mouse is on a scaled picture: browsers differ, so it is worked out here */
for (const [name, side, at] of [['offsetX', 'left', 'clientX'], ['offsetY', 'top', 'clientY']]) { const old = Object.getOwnPropertyDescriptor(MouseEvent.prototype, name).get; Object.defineProperty(MouseEvent.prototype, name, { configurable: true, get() { const t = this.target; return t instanceof HTMLCanvasElement ? (this[at] - t.getBoundingClientRect()[side]) / k : old.call(this); } }); }
addEventListener('resize', layout);
/* from scene to scene inside the same page: Flash's player stays loaded, only the movie starts anew. Every 15th time a fresh page after all, to give memory back */
/* the last room on every island, for the home screen */
const been = (i, r) => { if (!i || !r || r === 'Home' || /^AdGround|^AdSky|^AdUnder/.test(r)) return; try { const p = JSON.parse(localStorage.getItem('popPlaces') || '{}'); if (i !== 'Spillway') { p[i] = r; localStorage.setItem('popPlaces', JSON.stringify(p)); } const b = JSON.parse(localStorage.getItem('popBeen') || '{}'); if (!(b[i] ||= []).includes(r)) { b[i].push(r); localStorage.setItem('popBeen', JSON.stringify(b)); } } catch {} }; { const q = new URLSearchParams(location.search); if (q.get('startup_path') === 'gameplay') been(q.get('island'), q.get('room')); }
let soft = 0; window.popSoft = (island, room, path) => { been(island, room);
  const g = document.getElementById('game'); if (room === 'Home' || !g || g.src !== '/framework.swf' || movies().length !== 1 || typeof flashpointLoad !== 'function' || document.querySelectorAll('pop-movie').length !== 1 || !window.popInScene || ++soft > 15) return false;
  window.popSky?.(); window.popRestart?.(); fetch('/app/log', { method: 'POST', body: 'scene ' + island + ' ' + room }).catch(() => {}); history.replaceState(null, '', '/base.php?' + new URLSearchParams({ room, island, startup_path: path })); g.player?.remove(); g.player = null; setTimeout(() => flashpointLoad(island, room, path), 80); return true;
};
class Movie extends HTMLElement {
  get width() { return +this.getAttribute('width') || 800; } set width(v) { this.setAttribute('width', v); layout(); } get height() { return +this.getAttribute('height') || 480; } set height(v) { this.setAttribute('height', v); layout(); }
  get src() { return this.getAttribute('src') || ''; } set src(v) { this.setAttribute('src', v); this.start(); }
  connectedCallback() { layout(); if (this.src && !this.player) this.start(); } disconnectedCallback() { this.player?.remove(); this.player = null; layout(); }
  async start() {
    window.popInScene = this.src === '/framework.swf' && this.width === 1010;
    if (this.src === '/framework.swf' && this.width === 1010 ) { const w = popWideFor(); if (w) { const f = new URLSearchParams(this.getAttribute('flashvars')); const pad = !PHONE || [...navigator.getGamepads?.() || []].some(Boolean); f.set('popWide', w); f.set('popEach', pad ? 0 : 2); f.set('popPad', 1); this.setAttribute('flashvars', f); this.setAttribute('height', 480); this.setAttribute('width', w); } }
    if (!this.isConnected) return; this.player?.remove(); if (!window.RufflePlayer.newest) await new Promise((r) => addEventListener('load', r, { once: true })); const p = this.player = window.RufflePlayer.newest().createPlayer(); p.style.cssText = 'display:block;width:100%;height:100%'; this.append(p); layout();
    await p.ruffle().load({ url: new URL(this.src, location.href).href, base: location.origin + '/', parameters: Object.fromEntries(new URLSearchParams(this.getAttribute('flashvars') || '')), scale: 'noScale', salign: 'TL', backgroundColor: '#139FFD', wmode: 'opaque', allowScriptAccess: true, menu: false, letterbox: 'off' }); if (this.id === 'game') p.focus();
  }
  newUser(...a) { PopSaves.guard = false; return this.player?.ruffle().callExternalInterface('newUser', ...a); } returnUser(...a) { PopSaves.guard = false; PopSaves.returning = true; /* the title screen's made-up character is written once more as its movie ends: not over the real one */ return this.player?.ruffle().callExternalInterface('returnUser', ...a); }
}
customElements.define('pop-movie', Movie); new MutationObserver(layout).observe(document, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
/* "a new user deletes all save data": only worth asking when there is an earlier player */
{ const old = Object.keys(localStorage).some((n) => /\/\/Char$/.test(n) && atob(localStorage[n]).includes('flashpointReady')), ask = window.confirm; window.confirm = (t) => !old && /^Creating a new user/.test(t) ? true : ask.call(window, t); }
addEventListener('keydown', (e) => { if (e.key === 'F10') { e.preventDefault(); e.stopPropagation(); popWide(); } if (e.key === 'F11' || (e.altKey && e.key === 'Enter')) e.stopPropagation(); if (parent !== window) parent.keys?.(e); }, true);
/* how fast it runs, for the notes: once per scene, 20 seconds in. Numbers only: loading time, pictures a second, working time per picture, graphics chip */
{ let born = performance.now(); const T = []; window.popRestart = () => { born = performance.now(); ready = 0; T.length = 0; }; let ready = 0, raf = window.requestAnimationFrame; window.requestAnimationFrame = (f) => raf.call(window, (t) => { const a = performance.now(); f(t); if (ready) T.push(performance.now() - a); });
  const say = console.log.bind(console); console.log = (...a) => { say(...a); if (!ready && /gameplay frame 26/.test(String(a[0]))) { ready = performance.now(); setTimeout(() => window.popLand?.(), 250); const mine = ready; setTimeout(() => { if (mine !== ready) return; let gpu = ''; try { const g = document.createElement('canvas').getContext('webgl'), x = g.getExtension('WEBGL_debug_renderer_info'); gpu = g.getParameter(x ? x.UNMASKED_RENDERER_WEBGL : g.RENDERER); g.getExtension('WEBGL_lose_context')?.loseContext(); } catch {}
    { const p = T.length * 1000 / (performance.now() - ready), m = [...T].sort((x, y) => x - y)[T.length >> 1]; if (!document.hidden && p < 42 && devicePixelRatio > 1) try { localStorage.setItem('popSharp', JSON.stringify([Math.max(1, +(devicePixelRatio * .75).toFixed(2)), Date.now()])); } catch {} }
    const n = T.length, secs = (performance.now() - ready) / 1000; T.sort((x, y) => x - y); fetch('/app/log', { method: 'POST', body: `speed: loaded in ${Math.round(ready - born)} ms, ${(n / secs).toFixed(0)} pictures/s, work ${T[n >> 1]?.toFixed(1)} ms (slow ones ${T[n * .95 | 0]?.toFixed(1)}), busy ${Math.round(T.reduce((x, y) => x + y, 0) / secs / 10)} %, window ${innerWidth}x${innerHeight} at ${devicePixelRatio.toFixed(2)}, ${gpu}` }).catch(() => {}); }, 20000); } }; }
/* full screen belongs to the outer page, so it stays through scene changes. On an Xbox, B ends it; the next click brings it back */
addEventListener('pointerup', (e) => { if (e.isTrusted && parent !== window) parent.clicked?.(); }, true);
/* Flash keeps its saves in memory until the page closes, but phones and consoles end an app without closing it. Ruffle writes them on "pagehide", so it gets one whenever the app
   goes to the background, and every 15 seconds */
const saveNow = () => { if (window.popInScene) dispatchEvent(new PageTransitionEvent('pagehide')); }; window.popSave = saveNow; addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); }, true); setInterval(() => { if (!document.hidden) saveNow(); }, 15000);
