// Serves the GC Recomp PWA from files embedded in site.js, with the cross-origin isolation headers
// that shared memory (guest threads) needs, plus two small endpoints for hands-free testing:
//   POST /__recomp/report  a run's report -> this account's D1 database "ube-reports" (table reports, kind recomp-*)
//   GET  /__recomp/build   the deployed build id (open pages reload themselves when it changes)
import { FILES, BUILD } from './site.js';
import { room } from './room.js';
export { Room } from './room.js';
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
    // One-time private upload of the game's code files (main.dol, RELS.arc, rels/*.rel) into D1 table gamefiles.
    // Write-only: nothing here serves the files back. Restricted to Wind Waker (USA) and a fixed name pattern, size-capped.
    if (p === '/__recomp/file' && req.method === 'POST') {
      try {
        const text = await req.text();
        if (text.length > 1200000) return json({ error: 'too large' }, 413);
        const j = JSON.parse(text);
        const name = String(j.name || ''), part = j.part | 0, parts = j.parts | 0, size = j.size | 0;
        if (j.game !== 'GZLE01') return json({ error: 'unsupported game' }, 400);
        if (!/^(sys\/main\.dol|files\/RELS\.arc|files\/rels\/[A-Za-z0-9_.-]+\.rel|capture\/(ram\.gz|fifo\.bin|gxstate\.bin))$/.test(name)) return json({ error: 'bad name' }, 400);
        if (parts < 1 || parts > 32 || part < 0 || part >= parts || size < 1 || size > 24 << 20 || !/^[0-9a-f]{40}$/.test(String(j.sha1))) return json({ error: 'bad part' }, 400);
        if (typeof j.data !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(j.data)) return json({ error: 'bad data' }, 400);
        const used = await env.DB.prepare('SELECT COALESCE(SUM(length(data)),0) AS n FROM gamefiles WHERE NOT (game = ? AND name = ? AND part = ?)').bind(j.game, name, part).first();
        if ((used?.n ?? 0) + j.data.length > 64 << 20) return json({ error: 'storage cap reached' }, 507);
        await env.DB.prepare('INSERT OR REPLACE INTO gamefiles (game, name, part, parts, size, sha1, data) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(j.game, name, part, parts, size, j.sha1, j.data).run();
        return json({ ok: true });
      } catch (e) { return json({ error: String(e && e.message || e) }, 500); }
    }
    // Magma online: the room that introduces two players, and the friend's page
    if (p.startsWith('/magma/room/')) return room(req, env, p);
    if (p === '/magma') return Response.redirect(new URL('/magma/' + new URL(req.url).search, req.url).toString(), 302);
    if (p.endsWith('/')) p += 'index.html';
    const b = body(p);
    if (b === null) return new Response('Not found', { status: 404, headers: ISO });
    return new Response(b, { headers: { 'content-type': FILES[p][0], 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', ...ISO } });
  },
};
