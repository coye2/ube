// Serves the GC Recomp PWA from files embedded in site.js, with the cross-origin isolation headers
// that shared memory (guest threads) needs, plus two small endpoints for hands-free testing:
//   POST /__recomp/report  a run's report -> this account's D1 database "ube-reports" (table reports, kind recomp-*)
//   GET  /__recomp/build   the deployed build id (open pages reload themselves when it changes)
import { FILES, BUILD } from './site.js';
const cache = new Map();
const ISO = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp', 'cross-origin-resource-policy': 'same-origin' };
function body(p) {
  const f = FILES[p]; if (!f) return null;
  if (!f[2]) return f[1];
  let b = cache.get(p);
  if (!b) { const s = atob(f[1]); b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); cache.set(p, b); }
  return b;
}
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...ISO } });
export default {
  async fetch(req, env) {
    let p = new URL(req.url).pathname;
    if (p === '/__recomp/build') return new Response(BUILD, { headers: { 'content-type': 'text/plain', 'cache-control': 'no-store', ...ISO } });
    if (p === '/__recomp/report' && req.method === 'POST') {
      try {
        const text = await req.text();
        if (text.length > 65536) return json({ error: 'too large' }, 413);
        const j = JSON.parse(text);
        if (!env.DB) return json({ error: 'no D1 binding' }, 500);
        await env.DB.prepare('INSERT INTO reports (run, kind, body) VALUES (?, ?, ?)')
          .bind(String(j.run || '').slice(0, 64), ('recomp-' + String(j.kind || '')).slice(0, 24), text).run();
        return json({ ok: true });
      } catch (e) { return json({ error: String(e && e.message || e) }, 500); }
    }
    if (p.endsWith('/')) p += 'index.html';
    const b = body(p);
    if (b === null) return new Response('Not found', { status: 404, headers: ISO });
    return new Response(b, { headers: { 'content-type': FILES[p][0], 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', ...ISO } });
  },
};
