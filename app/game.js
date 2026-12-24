/* runs before the game's own page: Flash through Ruffle, addresses of the old site to this device, and the picture as large as the window */
const PHONE = matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches; if (!/charLazyLoad=/.test(document.cookie)) document.cookie = 'charLazyLoad=1;expires=' + new Date(Date.now() + 3e11).toUTCString() + ';path=/';   /* start a scene without waiting for every outfit */
window.RufflePlayer = { config: { publicPath: '/app/ruffle/', polyfills: false, autoplay: 'on', unmuteOverlay: 'hidden', splashScreen: false, letterbox: 'off', quality: PHONE ? 'medium' : 'high', contextMenu: 'off', allowNetworking: 'all', allowScriptAccess: true, openUrlMode: 'allow', warnOnUnsupportedContent: false, maxExecutionDuration: 60, logLevel: 'warn',
  urlRewriteRules: [[/^https?:\/\/(?:[\w-]+\.)*poptropica\.com(?::\d+)?\/?(.*)$/i, location.origin + '/$1']] } };
{ let n = 0; for (const k of ['warn', 'error']) { const o = console[k].bind(console); console[k] = (...a) => { o(...a); if (n++ < 60) fetch('/app/log', { method: 'POST', body: k + ': ' + a.map(String).join(' ') }).catch(() => {}); }; } }
/* <pop-movie> stands in for the old plugin's <embed>: same attributes, plays through Ruffle, passes calls on. The picture is drawn at window size:
   the movie keeps its own measurements, the browser scales it by k, and Ruffle is told of k times as many pixels, so it stays sharp. */
let k = 1; const real = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio'), ratio = () => real.get.call(window); Object.defineProperty(window, 'devicePixelRatio', { configurable: true, get: () => PHONE ? Math.min(ratio() * k, 1.7) : ratio() * k });
const movies = () => [...document.querySelectorAll('pop-movie')].filter((m) => !m.hidden);
let zoom = false; try { zoom = localStorage.getItem('popZoom') === '1'; } catch {}
window.popZoom = (on) => { zoom = on; localStorage.setItem('popZoom', on ? '1' : '0'); layout(); }; const inScene = (l) => l.length === 1 && l[0].width === 1010;   /* zoom: only the scene itself (640 x 480 of the frame), larger */
function layout() {
  const l = movies(); if (!l.length) return; const w = Math.max(...l.map((m) => m.width)), h = l.reduce((a, m) => a + m.height, 0), near = zoom && inScene(l); k = (near ? Math.min(innerWidth / 640, innerHeight / 480) : Math.min(innerWidth / w, innerHeight / h)) || 1; let y = near ? innerHeight / 2 - 342 * k : (innerHeight - h * k) / 2;
  for (const m of l) { m.style.cssText = `position:absolute;display:block;overflow:hidden;transform-origin:0 0;width:${m.width}px;height:${m.height}px;left:${near ? innerWidth / 2 - 505 * k : (innerWidth - m.width * k) / 2}px;top:${y}px;transform:scale(${k});clip-path:${near ? 'inset(100px 183px 61px 183px round 8px)' : 'none'}`; y += m.height * k; }
  parent !== window && parent.scene?.(inScene(l), zoom);
}
/* where a finger or the mouse is on a scaled picture: browsers differ, so it is worked out here */
for (const [name, side, at] of [['offsetX', 'left', 'clientX'], ['offsetY', 'top', 'clientY']]) { const old = Object.getOwnPropertyDescriptor(MouseEvent.prototype, name).get; Object.defineProperty(MouseEvent.prototype, name, { configurable: true, get() { const t = this.target; return t instanceof HTMLCanvasElement ? (this[at] - t.getBoundingClientRect()[side]) / k : old.call(this); } }); }
addEventListener('resize', layout);
class Movie extends HTMLElement {
  get width() { return +this.getAttribute('width') || 800; } set width(v) { this.setAttribute('width', v); layout(); } get height() { return +this.getAttribute('height') || 480; } set height(v) { this.setAttribute('height', v); layout(); }
  get src() { return this.getAttribute('src') || ''; } set src(v) { this.setAttribute('src', v); this.start(); }
  connectedCallback() { layout(); if (this.src && !this.player) this.start(); } disconnectedCallback() { this.player?.remove(); this.player = null; layout(); }
  async start() {
    if (!this.isConnected) return; this.player?.remove(); if (!window.RufflePlayer.newest) await new Promise((r) => addEventListener('load', r, { once: true })); const p = this.player = window.RufflePlayer.newest().createPlayer(); p.style.cssText = 'display:block;width:100%;height:100%'; this.append(p); layout();
    await p.ruffle().load({ url: new URL(this.src, location.href).href, base: location.origin + '/', parameters: Object.fromEntries(new URLSearchParams(this.getAttribute('flashvars') || '')), scale: 'noScale', salign: 'TL', backgroundColor: '#139FFD', wmode: 'opaque', allowScriptAccess: true, menu: false, letterbox: 'off' }); if (this.id === 'game') p.focus();
  }
  newUser(...a) { return this.player?.ruffle().callExternalInterface('newUser', ...a); } returnUser(...a) { PopSaves.returning = true; /* the title screen's made-up character is written once more as its movie ends: not over the real one */ return this.player?.ruffle().callExternalInterface('returnUser', ...a); }
}
customElements.define('pop-movie', Movie); new MutationObserver(layout).observe(document, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
/* "a new user deletes all save data": only worth asking when there is an earlier player */
{ const old = Object.keys(localStorage).some((n) => /\/\/Char$/.test(n) && atob(localStorage[n]).includes('flashpointReady')), ask = window.confirm; window.confirm = (t) => !old && /^Creating a new user/.test(t) ? true : ask.call(window, t); }
addEventListener('keydown', (e) => { if (e.key === 'F11' || (e.altKey && e.key === 'Enter')) e.stopPropagation(); if (parent !== window) parent.keys?.(e); }, true);
/* how fast it runs, for the notes: once per scene, 20 seconds in. Numbers only: loading time, pictures a second, working time per picture, graphics chip */
{ const born = performance.now(), T = []; let ready = 0, raf = window.requestAnimationFrame; window.requestAnimationFrame = (f) => raf.call(window, (t) => { const a = performance.now(); f(t); if (ready) T.push(performance.now() - a); });
  const say = console.log.bind(console); console.log = (...a) => { say(...a); if (!ready && /gameplay frame 26/.test(String(a[0]))) { ready = performance.now(); setTimeout(() => { let gpu = ''; try { const g = document.createElement('canvas').getContext('webgl'), x = g.getExtension('WEBGL_debug_renderer_info'); gpu = g.getParameter(x ? x.UNMASKED_RENDERER_WEBGL : g.RENDERER); g.getExtension('WEBGL_lose_context')?.loseContext(); } catch {}
    const n = T.length, secs = (performance.now() - ready) / 1000; T.sort((x, y) => x - y); fetch('/app/log', { method: 'POST', body: `speed: loaded in ${Math.round(ready - born)} ms, ${(n / secs).toFixed(0)} pictures/s, work ${T[n >> 1]?.toFixed(1)} ms (slow ones ${T[n * .95 | 0]?.toFixed(1)}), busy ${Math.round(T.reduce((x, y) => x + y, 0) / secs / 10)} %, window ${innerWidth}x${innerHeight} at ${devicePixelRatio.toFixed(2)}, ${gpu}` }).catch(() => {}); }, 20000); } }; }
