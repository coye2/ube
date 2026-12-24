// Pop Islands' own small web server, only for this PC (127.0.0.1). The first time it fetches the old islands from Flashpoint Archive (one zip), checks them,
// and then answers for www.poptropica.com out of that zip; nothing is unpacked or changed. Usage: node server.mjs [--data DIR] [--pack FILE] [--port N] [--no-window]
import http from 'node:http'; import https from 'node:https'; import fs from 'node:fs'; import path from 'node:path'; import zlib from 'node:zlib'; import os from 'node:os'; import crypto from 'node:crypto'; import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url'; import { fixMovie, calmLayers } from './fix.mjs';
const here = path.dirname(fileURLToPath(import.meta.url)), opt = (n, d) => { const k = process.argv.indexOf(n); return k > 0 ? process.argv[k + 1] : d; }, PORT = +opt('--port', 47625);
const data = opt('--data', path.join(process.env.LOCALAPPDATA || os.homedir(), 'PopIslands')); fs.mkdirSync(data, { recursive: true }); const log = fs.createWriteStream(path.join(data, 'log.txt')); const say = (...a) => { const t = a.join(' '); console.log(t); log.write(t + '\n'); };
const PACK = { url: 'https://download.flashpointarchive.org/gib-roms/Games/51240ae7-1fa8-4ee7-8d64-9dbf5019eab8-1778180003621.zip', size: 219771985, sha: '05d3f632e70210ecb1eda4f711bc41991bda9131f96df3be83083ad5880b18ae' }, packFile = opt('--pack', path.join(data, 'islands.zip')), SITE = 'www.poptropica.com/';
const TYPE = { swf: 'application/x-shockwave-flash', html: 'text/html; charset=utf-8', htm: 'text/html', js: 'text/javascript', wasm: 'application/wasm', xml: 'text/xml', txt: 'text/plain', php: 'text/plain', mp3: 'audio/mpeg', png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', flv: 'video/x-flv', json: 'application/json', css: 'text/css', ico: 'image/x-icon', ttf: 'font/ttf' };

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
/* ---- the islands: fetched once, goes on where it stopped, checked before use ---- */
const state = { step: 'start', got: 0, size: PACK.size, problem: '', islands: [] }; let zip = null;
function fetchTo(url, part, at) {
  return new Promise((ok, no) => {
    const r = https.get(url, { headers: at ? { range: `bytes=${at}-` } : {} }, (a) => {
      if (a.statusCode >= 300 && a.statusCode < 400 && a.headers.location) { a.resume(); return ok(fetchTo(new URL(a.headers.location, url).href, part, at)); }
      if (a.statusCode !== 200 && a.statusCode !== 206) { a.resume(); return no(new Error('the server answered ' + a.statusCode)); }
      if (a.statusCode === 200) at = 0; state.got = at; const w = fs.createWriteStream(part, { flags: at ? 'a' : 'w' }); a.on('data', (b) => { state.got += b.length; }); a.on('error', no); w.on('error', no); a.on('aborted', () => no(new Error('the connection was cut'))); w.on('finish', ok); a.pipe(w);
    }); r.on('error', no); r.setTimeout(30000, () => r.destroy(new Error('no answer for 30 seconds')));
  });
}
const shaOf = (f) => new Promise((ok, no) => { const h = crypto.createHash('sha256'); fs.createReadStream(f).on('data', (b) => h.update(b)).on('end', () => ok(h.digest('hex'))).on('error', no); });
let busy = false;
async function getIslands() {
  if (busy || zip) return; busy = true; state.problem = '';
  try {
    if (!fs.existsSync(packFile)) {
      const part = packFile + '.part'; state.step = 'download';
      for (let k = 0; ; k++) { const at = fs.existsSync(part) ? fs.statSync(part).size : 0; if (at >= PACK.size) break; try { await fetchTo(PACK.url, part, at); } catch (e) { say('download: ' + e.message); if (k >= 5) throw e; await new Promise((r) => setTimeout(r, 1500 * (k + 1))); } }
      state.step = 'check'; if (await shaOf(part) !== PACK.sha) { fs.rmSync(part); throw new Error('the file arrived damaged'); } fs.renameSync(part, packFile);
    }
    zip = openZip(packFile); say(`islands: ${zip.files.size} files`); state.islands = islands(); state.step = 'ready';
  } catch (e) { say('islands: ' + e.message); state.step = 'problem'; state.problem = e.message; } busy = false;
}
/* the game's own list: name, main street, title */
function islands() {
  const names = Object.fromEntries([...String(zip.get(SITE + 'get_inventory_menu.php')).matchAll(/'(\w+)' => '((?:[^'\\]|\\.)*)'/g)].map((m) => [m[1], m[2].replace(/\\'/g, "'")])), x = String(zip.get(SITE + 'framework/data/config.xml')), at = {};
  for (const m of x.matchAll(/<island>([\s\S]*?)<\/island>/g)) { const t = (n) => new RegExp(`<${n}>([^<]*)<`).exec(m[1])?.[1].trim() || ''; at[t('name')] = t('islandMain'); }
  return Object.entries(names).filter(([k]) => at[k]).map(([k, title]) => ({ id: k, room: at[k], title }));
}
/* the few pages that were programs on the game's server */
const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'), form = (o) => encodeURIComponent(JSON.stringify(o)).replace(/%20/g, '+');
function program(name, text, q, post) {
  if (name === 'base.php' || name === 'save_image.php') { const input = name === 'base.php' && !post ? q : post || {}; text = text.replace(/<\?php[\s\S]*?\?>/, () => esc(JSON.stringify(input))); return { type: TYPE.html, text: name === 'base.php' ? text.replace(/<embed ([^>]*)>/, '<pop-movie $1></pop-movie>').replace('<head>', '<head><script src="/app/saves.js"></script><script src="/app/game.js"></script><script src="/app/ruffle/ruffle.js"></script><style>html,body{margin:0;height:100%;overflow:hidden}</style>') : text }; }
  if (name === 'index.php') return { type: TYPE.html, text };
  if (name === 'time.php') return { type: TYPE.txt, text: String(Math.floor(Date.now() / 1000)) };
  if (name === 'get_inventory_menu.php') { const o = {}; for (const m of text.replace(/^\s*\/\/.*$/gm, '').matchAll(/'(\w+)' => '((?:[^'\\]|\\.)*)'/g)) o[m[1]] = m[2].replace(/\\'/g, "'"); return { type: TYPE.txt, text: 'answer=ok&json=' + form(o) }; }
  if (name === 'list_redeemable_items.php') { const cards = [...text.matchAll(/'id' => '(\d+)'[^\n]*\n\s*'price' => '(\d+)'/g)].map((m) => ({ id: m[1], price: m[2] })), o = {}; for (const c of String((post || q).cats || '').split('|')) o[encodeURIComponent(c)] = c === '2001' ? cards : []; return { type: TYPE.txt, text: 'items_info=' + JSON.stringify(o) }; }
  return { type: TYPE.txt, text };
}
const missing = new Set(); let fixed = null;
async function body(req) { const l = []; let n = 0; for await (const c of req) { l.push(c); if ((n += c.length) > 3e7) break; } return Buffer.concat(l); }
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url.replace(/^\/{2,}/, '/'), 'http://127.0.0.1:' + PORT), send = (code, type, b) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'content-length': Buffer.byteLength(b) }); res.end(req.method === 'HEAD' ? undefined : b); };
  try {
    if (!/^(127\.0\.0\.1|localhost)(:|$)/.test(req.headers.host || '')) return send(403, 'text/plain', '');
    if (u.pathname === '/app/' ) return send(200, TYPE.html, fs.readFileSync(path.join(here, 'index.html')));
    if (u.pathname === '/app/state') { if (u.searchParams.has('again')) getIslands(); return send(200, TYPE.json, JSON.stringify(state)); }
    if (u.pathname === '/app/log' && req.method === 'POST') { say('player: ' + String(await body(req)).slice(0, 4000).replace(/\s+/g, ' ')); return send(200, 'text/plain', ''); }
    if (u.pathname.startsWith('/app/')) { const f = path.join(here, path.normalize(decodeURIComponent(u.pathname.slice(5)))); if (!f.startsWith(here) || !fs.existsSync(f)) return send(404, 'text/plain', ''); res.setHeader('cache-control', 'max-age=3600'); return send(200, TYPE[path.extname(f).slice(1)] || 'application/octet-stream', fs.readFileSync(f)); }
    if (!zip) return send(503, 'text/plain', '');
    let name = decodeURIComponent(u.pathname).replace(/\/{2,}/g, '/').slice(1).toLowerCase(); if (!name || name === 'index.html' || name === 'index.php') { res.writeHead(302, { location: '/base.php' }); return res.end(); }
    const b = zip.get(SITE + name); if (!b) { if (!missing.has(name)) { missing.add(name); say('missing ' + req.method + ' /' + name + u.search); } return send(404, 'text/plain', ''); }
    if (name === 'framework.swf') return send(200, TYPE.swf, fixed ??= fixMovie(calmLayers(b)));
    if (name.endsWith('.swf')) { let m = b; try { m = calmLayers(b); } catch (e) { say('layers of ' + name + ': ' + e.message); } return send(200, TYPE.swf, m); } if (!name.endsWith('.php')) return send(200, TYPE[path.extname(name).slice(1)] || 'application/octet-stream', b);
    const post = req.method === 'POST' ? Object.fromEntries(new URLSearchParams(String(await body(req)))) : null, q = Object.fromEntries(u.searchParams); if (name === 'base.php') say('scene ' + req.method + ' ' + u.search + ' ' + JSON.stringify(post || q)); const p = program(name, String(b), q, post); send(200, p.type, p.text);
  } catch (e) { say('error ' + req.url + ': ' + e.stack); send(500, 'text/plain', ''); }
});
function show() {
  const url = `http://127.0.0.1:${PORT}/app/`; if (process.argv.includes('--no-window')) return; if (process.platform !== 'win32') return say(url);
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean).map((d) => d + '/Microsoft/Edge/Application/msedge.exe').find((f) => fs.existsSync(f)); if (!edge) { spawn('cmd', ['/c', 'start', '', url], { detached: true }); return; }
  const w = spawn(edge, ['--app=' + url, '--user-data-dir=' + path.join(data, 'window'), '--no-first-run', '--no-default-browser-check', '--window-size=1280,860', '--autoplay-policy=no-user-gesture-required']); w.on('exit', () => { say('window closed'); setTimeout(() => process.exit(0), 300); });
}
server.on('error', (e) => { if (e.code === 'EADDRINUSE') { say('already running'); show(); } else throw e; }); server.listen(PORT, '127.0.0.1', () => { say('ready'); getIslands(); show(); });
