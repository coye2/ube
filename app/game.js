/* runs before the game's own page: Flash through Ruffle, addresses of the old site to this PC, and the picture as large as the window */
window.RufflePlayer = { config: { publicPath: '/app/ruffle/', polyfills: false, autoplay: 'on', unmuteOverlay: 'hidden', splashScreen: false, letterbox: 'off', quality: 'best', contextMenu: 'off', allowNetworking: 'all', allowScriptAccess: true, openUrlMode: 'allow', warnOnUnsupportedContent: false, maxExecutionDuration: 60, logLevel: 'warn',
  urlRewriteRules: [[/^https?:\/\/(?:[\w-]+\.)*poptropica\.com(?::\d+)?\/?(.*)$/i, location.origin + '/$1']] } };
{ let n = 0; for (const k of ['warn', 'error']) { const o = console[k].bind(console); console[k] = (...a) => { o(...a); if (n++ < 60) fetch('/app/log', { method: 'POST', body: k + ': ' + a.map(String).join(' ') }).catch(() => {}); }; } }
/* <pop-movie> stands in for the old plugin's <embed>: same attributes, plays through Ruffle, passes calls on. The picture is drawn at window size:
   the movie keeps its own measurements, the browser scales it by k, and Ruffle is told of k times as many pixels, so it stays sharp. */
let k = 1; const real = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio'), ratio = () => real.get.call(window); Object.defineProperty(window, 'devicePixelRatio', { configurable: true, get: () => ratio() * k });
const movies = () => [...document.querySelectorAll('pop-movie')].filter((m) => !m.hidden);
function layout() {
  const l = movies(); if (!l.length) return; const w = Math.max(...l.map((m) => m.width)), h = l.reduce((a, m) => a + m.height, 0), next = Math.min(innerWidth / w, innerHeight / h) || 1; k = next; let y = (innerHeight - h * k) / 2;
  for (const m of l) { m.style.cssText = `position:absolute;display:block;overflow:hidden;transform-origin:0 0;width:${m.width}px;height:${m.height}px;left:${(innerWidth - m.width * k) / 2}px;top:${y}px;transform:scale(${k})`; y += m.height * k; }
}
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
