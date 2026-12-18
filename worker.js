// Ube's Worker: serves the app's static files (public/), plus three small endpoints for Ube Lab, the hands-free
// test mode (public/web/lab.js). Reports and the test queue live in the account's own D1 database "ube-reports";
// nothing is sent anywhere else.
//   POST /__ube/report  a diagnostics report from a running game (JSON, at most 64 KB)
//   GET  /__ube/next    the next queued test, marked running (or {} when the queue is empty)
//   POST /__ube/done    {id, result}: marks a test finished
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/__ube/')) return env.ASSETS.fetch(req);
    try {
      if (url.pathname === '/__ube/report' && req.method === 'POST') {
        const text = await req.text();
        if (text.length > 65536) return json({ error: 'too large' }, 413);
        const j = JSON.parse(text);
        await env.DB.prepare('INSERT INTO reports (run, kind, body) VALUES (?, ?, ?)')
          .bind(String(j.run || '').slice(0, 64), String(j.kind || '').slice(0, 24), text).run();
        return json({ ok: true });
      }
      if (url.pathname === '/__ube/next' && req.method === 'GET') {
        const job = await env.DB.prepare("SELECT id, params FROM jobs WHERE status = 'queued' ORDER BY id LIMIT 1").first();
        if (!job) return json({});
        await env.DB.prepare("UPDATE jobs SET status = 'running', started = datetime('now') WHERE id = ?").bind(job.id).run();
        return json({ id: job.id, params: JSON.parse(job.params) });
      }
      if (url.pathname === '/__ube/done' && req.method === 'POST') {
        const j = await req.json();
        // a test cut short because Safari went to the background goes back in the queue
        const again = j.result?.outcome === 'interrupted';
        await env.DB.prepare(again ? "UPDATE jobs SET status = 'queued', started = NULL WHERE id = ?"
          : "UPDATE jobs SET status = 'done', finished = datetime('now'), result = ? WHERE id = ?")
          .bind(...(again ? [Number(j.id) || 0] : [JSON.stringify(j.result ?? null).slice(0, 65536), Number(j.id) || 0])).run();
        return json({ ok: true });
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  },
};
