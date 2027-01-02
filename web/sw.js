/* Poptropica Islands on a phone: what the PC version's small server does, here in a service worker. The game's files come one by one from the Internet Archive's copy when a scene first
   asks for them, are checked against files.txt (name, size, checksum) and then stay in IndexedDB. Nothing of the game is on this app's own web server. */
importScripts('/app/fix.js', '/app/site.js'); const { program, type, nameOf } = PopSite, SHELL = 'pop-__BUILD__', FILES = __FILES__, PARTS = 'pop-parts-__PARTS__';
/* an update fetches only what changed: what an older version left here is compared by checksum. Six at a time, so that a game being played keeps its line */
const SUMS = __SUMS__, sumIs = async (r, want) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await r.arrayBuffer()))].slice(0, 5).map((x) => x.toString(16).padStart(2, '0')).join('') === want;
addEventListener('install', (e) => { skipWaiting(); e.waitUntil((async () => { const c = await caches.open(SHELL); let at = 0;
  const one = async () => { while (at < FILES.length) { const i = at++, f = FILES[i], o = await caches.match(f); if (o && (/\/ruffle\/.*_bg\./.test(f) || await sumIs(o.clone(), SUMS[i]))) { await c.put(f, o); continue; } for (let k = 0; ; k++) try { const r = await fetch(new Request(f, { cache: 'reload' })); if (!r.ok) throw Error(f + ' ' + r.status); await c.put(f, r); break; } catch (x) { if (k > 3) throw x; await new Promise((r) => setTimeout(r, 400 * 2 ** k)); } } };
  await Promise.all([1, 2, 3, 4, 5, 6].map(one)); })()); });
let bytes = 0, own_ = 0;
/* a line that has gone quiet is given up after a while and tried again, instead of waiting for ever */
async function pull(url, quiet = 15000) { const a = new AbortController(); let t = setTimeout(() => a.abort(), quiet); const again = () => { clearTimeout(t); t = setTimeout(() => a.abort(), quiet); }; try { const r = await fetch(url, { credentials: 'omit', signal: a.signal }); if (!r.ok) throw Error('answer ' + r.status); again(); const l = [], rd = r.body.getReader(); let n = 0; for (;;) { const { done, value } = await rd.read(); if (done) break; again(); l.push(value); n += value.length; bytes += value.length; } const b = new Uint8Array(n); let p = 0; for (const x of l) { b.set(x, p); p += x.length; } return { b, url: r.url }; } finally { clearTimeout(t); } }
addEventListener('activate', (e) => e.waitUntil((async () => { for (const k of await caches.keys()) if (k !== SHELL && k !== PARTS) await caches.delete(k); await clients.claim(); })()));
let base = null; const db = () => base ??= new Promise((ok, no) => { const r = indexedDB.open('pop', 1); r.onupgradeneeded = () => { r.result.createObjectStore('files'); r.result.createObjectStore('about'); }; r.onsuccess = () => { r.result.onclose = r.result.onversionchange = () => { r.result.close(); base = null; }; ok(r.result); }; r.onerror = () => { base = null; no(r.error); }; });
const read = async (n) => { const d = await db(); return new Promise((ok, no) => { const r = d.transaction('files').objectStore('files').get(n); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); }); };
const unpack = async (b, how) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream(how))).arrayBuffer());
const SOURCE = 'https://archive.org/download/poptropica-gamezips/AS2/83e1b5e7-4282-4bbd-868e-dcfa965e4abf.zip/content%2Fwww.poptropica.com%2F'; let near = '', index = null; const coming = new Map();
const list = () => index ??= (async () => { const r = (await (await caches.open(SHELL)).match('/app/files.txt')) || await fetch('/app/files.txt'), m = new Map(); for (const l of (await r.text()).split('\n')) { const [n, size, sum] = l.split('\t'); m.set(n.toLowerCase(), { n, size: +size, sum: parseInt(sum, 16) }); } return m; })().catch((e) => { index = null; throw e; });
const T = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? n >>> 1 ^ 0xedb88320 : n >>> 1; return n >>> 0; }), sumOf = (b) => { let c = ~0; for (let i = 0; i < b.length; i++) c = T[(c ^ b[i]) & 255] ^ c >>> 8; return ~c >>> 0; };
async function bring(name) {
  const f = (await list()).get(name); if (!f) return null;
  for (let k = 0; ; k++) try {
    const r = await pull((k < 2 && near || SOURCE) + encodeURIComponent(f.n)), b = r.b; if (b.length !== f.size || sumOf(b) !== f.sum) throw Error('not the right file');
    if (!near) { const at = r.url.lastIndexOf('content%2Fwww.poptropica.com%2F'); if (at > 0) near = r.url.slice(0, at + 31); }       /* the machine that has it: the next ones without a detour */
    const d = await db(); await new Promise((ok) => { const t = d.transaction('files', 'readwrite'); t.objectStore('files').put({ packed: false, data: b.buffer }, name); t.oncomplete = t.onerror = t.onabort = ok; }); return { packed: false, data: b.buffer };
  } catch (e) { near = ''; if (k >= 4) throw e; await new Promise((ok) => setTimeout(ok, 500 * 2 ** k)); }
}
const have = async (name) => (await read(name)) || (coming.get(name) ?? (() => { const p = bring(name).finally(() => coming.delete(name)); coming.set(name, p); return p; })());
async function movie(name, b) {
  const kind = String.fromCharCode(b[0], b[1], b[2]); if (kind !== 'CWS' && kind !== 'FWS') return b; const d = kind === 'CWS' ? await unpack(b.subarray(8), 'deflate') : b.subarray(8); let x = PopFix.layers(d); if (name === 'framework.swf') x = PopFix.scenes(x || d); if (name === 'char.swf') x = PopFix.limbs(x || d) || x; if (name === 'popups/travelmap.swf') x = PopFix.fly(x || d) || x; if (name === 'scenes/islandhome/scenehome.swf') x = PopFix.ages(x || d) || x; if (name === 'popups/travelmap.swf') { const r = await fetch('/app/island/lastshow/mapstop.bin'); if (r.ok) x = PopFix.stop(x || d, new Uint8Array(await r.arrayBuffer())) || x; } return x ? PopFix.whole(b, x) : b;
}
/* movies already unpacked and corrected: every scene asks for the same large ones again. At most 48 MB */
const warm = new Map(); let heat = 0; function keep(name, b) { if (b.length > 8e6) return; warm.set(name, b); heat += b.length; for (const [k, v] of warm) { if (heat < 48e6) break; warm.delete(k); heat -= v.length; } }
async function answer(req, u) {
  const hot = req.method === 'GET' && warm.get(nameOf(u.pathname)); if (hot) { warm.delete(nameOf(u.pathname)); warm.set(nameOf(u.pathname), hot); return new Response(hot, { headers: { 'content-type': 'application/x-shockwave-flash' } }); }
  const own = PopSite.own(nameOf(u.pathname)); if (own) { const c = await caches.open(PARTS), o = await c.match('/app/' + own); if (o) return o; own_++; const r = await fetch('/app/' + own).finally(() => { own_--; }); if (r.ok) await c.put('/app/' + own, r.clone()); return r; }
  const name = nameOf(u.pathname); if (name === 'index.php') return Response.redirect('/base.php', 302); const f = await have(name); if (!f) return new Response('', { status: 404 }); let b = f.packed ? await unpack(f.data, 'deflate-raw') : new Uint8Array(f.data); const say = (t, body) => new Response(body, { headers: { 'content-type': t } });
  if (!name.endsWith('.php')) { if (name.endsWith('.swf')) { try { b = await movie(name, b); } catch {} keep(name, b); } return say(type(name), b); }
  const post = req.method === 'POST' ? Object.fromEntries(new URLSearchParams(await req.text())) : null, p = program(name, new TextDecoder().decode(b), Object.fromEntries(u.searchParams), post); return say(p.type, p.text);
}
addEventListener('fetch', (e) => {
  const u = new URL(e.request.url); if (u.origin !== location.origin) return;
  if (u.pathname === '/app/log') { e.respondWith((async () => { const t = await e.request.text(); if (/^speed/.test(t)) await fetch('https://ube-recomp.pwr97pnmkn.workers.dev/__recomp/report', { method: 'POST', mode: 'no-cors', body: JSON.stringify({ run: 'pop __BUILD__', kind: 'pop', text: t.slice(0, 600) }) }).catch(() => {}); return new Response(''); })()); return; }
  /* what is still on its way, for the screen that waits for it */
  if (u.pathname === '/app/coming') { e.respondWith(new Response(JSON.stringify({ wait: coming.size + own_, bytes, first: [...coming.keys()].slice(0, 3) }), { headers: { 'content-type': 'application/json' } })); return; }
  if (u.pathname.startsWith('/app/music/')) { e.respondWith((async () => { const c = await caches.open(PARTS), o = await c.match(u.pathname); if (o) return o; const r = await fetch(u.pathname); if (r.status === 200) await c.put(u.pathname, r.clone()); return r; })()); return; }
  if (u.pathname === '/' || u.pathname.startsWith('/app/')) { e.respondWith((async () => (await (await caches.open(SHELL)).match(u.pathname)) || fetch(e.request))()); return; }
  if (u.pathname === '/sw.js' || u.pathname.startsWith('/apple-touch-icon') || u.pathname.startsWith('/cdn-cgi/')) return; e.respondWith(answer(e.request, u).catch((x) => new Response(String(x), { status: 500 })));
});
