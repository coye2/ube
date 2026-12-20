// Serves the GC Recomp PWA from files embedded in site.js.
import { FILES } from './site.js';
const cache = new Map();
function body(p) {
  const f = FILES[p]; if (!f) return null;
  if (!f[2]) return f[1];
  let b = cache.get(p);
  if (!b) { const s = atob(f[1]); b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); cache.set(p, b); }
  return b;
}
export default {
  async fetch(req) {
    let p = new URL(req.url).pathname;
    if (p.endsWith('/')) p += 'index.html';
    const b = body(p);
    if (b === null) return new Response('Not found', { status: 404 });
    return new Response(b, { headers: { 'content-type': FILES[p][0], 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' } });
  },
};
