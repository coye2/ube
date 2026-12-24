// The islands' own small web server, only for this PC (127.0.0.1). It answers for www.poptropica.com and the like out of the player's Flashpoint folder:
// zips are read in place, nothing is unpacked or changed. Usage: node server.mjs [--flashpoint DIR] [--port N] [--no-window]
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import zlib from 'node:zlib'; import os from 'node:os'; import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url)), opt = (n, d) => { const k = process.argv.indexOf(n); return k > 0 ? process.argv[k + 1] : d; }, PORT = +opt('--port', 47625);
const data = opt('--data', path.join(process.env.LOCALAPPDATA || os.homedir(), 'PopIslands')); fs.mkdirSync(data, { recursive: true }); const log = fs.createWriteStream(path.join(data, 'log.txt')); const say = (...a) => { const t = a.join(' '); console.log(t); log.write(t + '\n'); };
const TYPE = { swf: 'application/x-shockwave-flash', html: 'text/html; charset=utf-8', htm: 'text/html', js: 'text/javascript', wasm: 'application/wasm', xml: 'text/xml', txt: 'text/plain', php: 'text/plain', mp3: 'audio/mpeg', png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', flv: 'video/x-flv', json: 'application/json', css: 'text/css' };

/* ---- zip: the directory at the end, then single files ---- */
function openZip(file) {
  const fd = fs.openSync(file, 'r'), size = fs.fstatSync(fd).size, read = (at, n) => { const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, at); return b; };
  const tail = read(Math.max(0, size - 65557), Math.min(size, 65557)), e = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6])); if (e < 0) throw new Error('no zip: ' + file);
  let count = tail.readUInt16LE(e + 10), len = tail.readUInt32LE(e + 12), at = tail.readUInt32LE(e + 16);
  if (at === 0xffffffff || count === 0xffff) { const l = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 6, 7])), z = read(Number(tail.readBigUInt64LE(l + 8)), 56); count = Number(z.readBigUInt64LE(32)); len = Number(z.readBigUInt64LE(40)); at = Number(z.readBigUInt64LE(48)); }
  const dir = read(at, len), files = new Map(); let p = 0;
  for (let k = 0; k < count; k++) {
    const method = dir.readUInt16LE(p + 10), n = dir.readUInt16LE(p + 28), x = dir.readUInt16LE(p + 30), c = dir.readUInt16LE(p + 32); let packed = dir.readUInt32LE(p + 20), full = dir.readUInt32LE(p + 24), off = dir.readUInt32LE(p + 42); const name = dir.toString('utf8', p + 46, p + 46 + n);
    for (let q = p + 46 + n, end = q + x; q + 4 <= end;) { const id = dir.readUInt16LE(q), l = dir.readUInt16LE(q + 2); if (id === 1) { let r = q + 4; const next = () => { const v = Number(dir.readBigUInt64LE(r)); r += 8; return v; }; if (full === 0xffffffff) full = next(); if (packed === 0xffffffff) packed = next(); if (off === 0xffffffff) off = next(); } q += 4 + l; }
    if (!name.endsWith('/')) files.set(name.replace(/\\/g, '/').replace(/^content\//i, '').toLowerCase(), { method, packed, off }); p += 46 + n + x + c;
  }
  return { file, files, get(name) { const f = files.get(name); if (!f) return null; const h = read(f.off, 30), b = read(f.off + 30 + h.readUInt16LE(26) + h.readUInt16LE(28), f.packed); return f.method ? zlib.inflateRawSync(b) : b; } };
}
/* ---- where Flashpoint is, and which of its games are Poptropica ---- */
function findFlashpoint() {
  const home = os.homedir(), saved = path.join(data, 'flashpoint.txt'), list = [opt('--flashpoint', ''), fs.existsSync(saved) ? fs.readFileSync(saved, 'utf8').trim() : ''];
  for (const r of [home + '/Desktop', home + '/OneDrive/Desktop', home + '/Downloads', home, home + '/Documents', 'C:', 'C:/games', 'D:']) try { for (const d of fs.readdirSync(r + '/', { withFileTypes: true })) if (d.isDirectory() && /flashpoint/i.test(d.name)) list.push(path.join(r, d.name)); } catch {}
  for (const d of list) if (d) for (const x of [d, path.join(d, 'Flashpoint')]) if (fs.existsSync(path.join(x, 'Data')) || fs.existsSync(path.join(x, 'Legacy'))) { fs.writeFileSync(saved, x); return x; } return null;
}
const state = { flashpoint: null, zips: [], folders: [], games: [], problem: '' };
async function look() {
  state.zips = []; state.folders = []; state.games = []; state.problem = ''; const fp = state.flashpoint = findFlashpoint(); if (!fp) { state.problem = 'flashpoint'; return; }
  for (const d of ['Legacy/htdocs', 'Server/htdocs']) if (fs.existsSync(path.join(fp, d))) state.folders.push(path.join(fp, d));
  const db = path.join(fp, 'Data', 'flashpoint.sqlite'), ids = new Map();
  if (fs.existsSync(db)) try {
    const { DatabaseSync } = await import('node:sqlite'), s = new DatabaseSync(db, { readOnly: true }); const cols = (t) => new Set(s.prepare(`pragma table_info(${t})`).all().map((c) => c.name)), g = cols('game'), gd = cols('game_data');
    for (const r of s.prepare(`select * from game where title like '%poptropica%' or series like '%poptropica%'`).all()) { let run = r.launchCommand || ''; if (gd.has('launchCommand')) { const x = s.prepare('select * from game_data where gameId = ? order by id desc').all(r.id).find((y) => y.launchCommand); if (x) run = x.launchCommand; } ids.set(r.id, { id: r.id, title: r.title, run, note: String(r.notes || '').slice(0, 400) }); } s.close();
  } catch (e) { say('database: ' + e.message); }
  const dir = path.join(fp, 'Data', 'Games'); if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) if (/\.zip$/i.test(f)) try { const id = f.slice(0, 36), known = ids.get(id); if (ids.size && !known) continue; const z = openZip(path.join(dir, f)); if (!known && ![...z.files.keys()].some((n) => /poptropica/i.test(n))) continue; z.id = id; state.zips.push(z); if (known) known.here = true; else ids.set(id, { id, title: 'Poptropica', run: '', here: true }); } catch (e) { say(f + ': ' + e.message); }
  for (const g of ids.values()) if (!g.run) { const z = state.zips.find((y) => y.id === g.id), n = z && [...z.files.keys()].find((k) => /(base|framework|shell|index)[^/]*\.(swf|html?)$/.test(k)); if (n) g.run = 'http://' + n; }
  state.games = [...ids.values()]; if (!state.zips.length) state.problem = 'game';
  say(`Flashpoint: ${fp}; ${state.games.length} Poptropica entries, ${state.zips.length} on this PC`); for (const g of state.games) say(`  ${g.here ? 'here' : 'not downloaded'}  ${g.title}  |  ${g.run}`); for (const z of state.zips) say(`  ${path.basename(z.file)}: ${z.files.size} files`);
}
/* a web address of the game -> its file: exact, with the question part (as archives name them), without it, index of a folder */
function find(url, first) {
  let p = decodeURIComponent(url.pathname).replace(/^\/+/, ''); const name = (url.host + '/' + p).replace(/\/{2,}/g, '/').toLowerCase(), q = url.search ? url.search.slice(1).toLowerCase() : '', hosts = [name]; const rest = name.slice(url.host.length + 1);
  if (/poptropica\.com$/.test(url.host)) for (const h of ['www.poptropica.com', 'static.poptropica.com', 'poptropica.com', 'xpop.poptropica.com']) if (h !== url.host) hosts.push(h + '/' + rest);
  const names = hosts.flatMap((n) => [...(q ? [n + '?' + q, n + '%3f' + q, n + '_' + q] : []), n, ...(n.endsWith('/') || !path.extname(n) ? ['index.html', 'index.php', 'index.htm'].map((i) => n.replace(/\/?$/, '/') + i) : [])]);
  const zips = [...state.zips].sort((a, b) => (b.id === first) - (a.id === first)); for (const n of names) { for (const z of zips) { const b = z.get(n); if (b) return { b, n }; } for (const d of state.folders) { const f = path.join(d, n); if (f.startsWith(d) && fs.existsSync(f) && fs.statSync(f).isFile()) return { b: fs.readFileSync(f), n }; } } return null;
}
const missing = new Set(); let current = '';
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1:' + PORT), send = (code, type, b) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'content-length': Buffer.byteLength(b) }); res.end(req.method === 'HEAD' ? undefined : b); };
  try {
    if (!/^(127\.0\.0\.1|localhost)(:|$)/.test(req.headers.host || '')) return send(403, 'text/plain', '');
    if (u.pathname === '/') return send(200, TYPE.html, fs.readFileSync(path.join(here, 'index.html')));
    if (u.pathname.startsWith('/app/')) { const f = path.join(here, path.normalize(u.pathname.slice(5))); if (!f.startsWith(here) || !fs.existsSync(f)) return send(404, 'text/plain', ''); return send(200, TYPE[path.extname(f).slice(1)] || 'application/octet-stream', fs.readFileSync(f)); }
    if (u.pathname === '/api/state') { await look(); return send(200, TYPE.json, JSON.stringify({ flashpoint: state.flashpoint, games: state.games, problem: state.problem })); }
    if (u.pathname === '/api/start') { current = u.searchParams.get('id') || ''; say('start ' + current); return send(200, TYPE.json, '{}'); }
    if (u.pathname === '/api/log' && req.method === 'POST') { let t = ''; for await (const c of req) { t += c; if (t.length > 4000) break; } say('player: ' + t.slice(0, 4000).replace(/\s+/g, ' ')); return send(200, 'text/plain', ''); }
    if (u.pathname.startsWith('/web/')) {                                   // /web/<host>/<path>: an address of the game
      const m = /^\/web\/([a-z0-9.-]+)(\/.*)?$/i.exec(u.pathname); if (!m) return send(404, 'text/plain', ''); const url = new URL('http://' + m[1] + (m[2] || '/') + u.search), f = find(url, current);
      if (f) return send(200, TYPE[path.extname(f.n.split('?')[0]).slice(1)] || 'application/octet-stream', f.b); if (!missing.has(url.href)) { missing.add(url.href); say('missing ' + req.method + ' ' + url.href); } return send(404, 'text/plain', '');
    }
    send(404, 'text/plain', '');
  } catch (e) { say('error ' + req.url + ': ' + e.stack); send(500, 'text/plain', ''); }
});
function show() {
  const url = `http://127.0.0.1:${PORT}/`; if (process.argv.includes('--no-window')) return; if (process.platform !== 'win32') return say(url);
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean).map((d) => d + '/Microsoft/Edge/Application/msedge.exe').find((f) => fs.existsSync(f)); if (!edge) { spawn('cmd', ['/c', 'start', '', url], { detached: true }); return; }
  const w = spawn(edge, ['--app=' + url, '--user-data-dir=' + path.join(data, 'window'), '--no-first-run', '--no-default-browser-check', '--window-size=1280,800', '--autoplay-policy=no-user-gesture-required']); w.on('exit', () => { say('window closed'); setTimeout(() => process.exit(0), 300); });
}
server.on('error', (e) => { if (e.code === 'EADDRINUSE') { say('already running'); show(); } else throw e; }); server.listen(PORT, '127.0.0.1', async () => { await look(); say('ready'); show(); });
