// Poptropica Islands' own small web server, only for this PC (127.0.0.1). The first time it fetches the old islands from Flashpoint Archive (one zip), checks them,
// and then answers for www.poptropica.com out of that zip; nothing is unpacked or changed. Usage: node server.mjs [--data DIR] [--pack FILE] [--port N] [--no-window]
import http from 'node:http'; import https from 'node:https'; import fs from 'node:fs'; import path from 'node:path'; import zlib from 'node:zlib'; import os from 'node:os'; import crypto from 'node:crypto'; import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url'; import './fix.js'; import './site.js';
const here = path.dirname(fileURLToPath(import.meta.url)), opt = (n, d) => { const k = process.argv.indexOf(n); return k > 0 ? process.argv[k + 1] : d; }, PORT = +opt('--port', 47625);
const data = opt('--data', path.join(process.env.LOCALAPPDATA || os.homedir(), 'PopIslands')); fs.mkdirSync(data, { recursive: true }); const log = fs.createWriteStream(path.join(data, 'log.txt')); const say = (...a) => { const t = a.join(' '); console.log(t); log.write(t + '\n'); };
const PACK = { url: 'https://download.flashpointarchive.org/gib-roms/Games/51240ae7-1fa8-4ee7-8d64-9dbf5019eab8-1778180003621.zip', size: 219771985, sha: '05d3f632e70210ecb1eda4f711bc41991bda9131f96df3be83083ad5880b18ae' }, packFile = opt('--pack', path.join(data, 'islands.zip'));
const { program, type, nameOf, ROOT } = globalThis.PopSite, fix = globalThis.PopFix;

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
const state = { step: 'start', got: 0, size: PACK.size, problem: '' }; let zip = null;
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
    zip = openZip(packFile); say(`islands: ${zip.files.size} files`); state.step = 'ready';
  } catch (e) { say('islands: ' + e.message); state.step = 'problem'; state.problem = e.message; } busy = false;
}
/* a movie as it is handed out: see fix.js. The last ones are kept, since a scene asks for the same few again and again */
const done = new Map();
function movie(name, b) {
  if (done.has(name)) return done.get(name); let out = b; if (/^[CF]WS$/.test(b.toString('latin1', 0, 3))) try { const d = b[0] === 0x43 ? zlib.inflateSync(b.subarray(8)) : b.subarray(8); let x = fix.layers(d); if (name === 'framework.swf') x = fix.scenes(x || d); if (name === 'char.swf') x = fix.limbs(x || d) || x; if (name === 'popups/travelmap.swf') x = fix.fly(x || d) || x; if (name === 'scenes/islandhome/scenehome.swf') x = fix.ages(x || d) || x; if (name === 'popups/travelmap.swf') x = fix.stop(x || d, fs.readFileSync(new URL('island/lastshow/mapstop.bin', import.meta.url))) || x; if (x) out = Buffer.from(fix.whole(b, x)); } catch (e) { say('movie ' + name + ': ' + e.message); }
  done.set(name, out); if (done.size > 400) done.delete(done.keys().next().value); return out;
}
const missing = new Set();
async function body(req) { const l = []; let n = 0; for await (const c of req) { l.push(c); if ((n += c.length) > 3e7) break; } return Buffer.concat(l); }
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url.replace(/^\/{2,}/, '/'), 'http://127.0.0.1:' + PORT), send = (code, type, b) => { res.writeHead(code, { 'content-type': type, 'cache-control': /^\/app\/ruffle\//.test(u.pathname) ? 'max-age=86400' : /\.(swf|mp3|png|jpg|ttf|xml)$/.test(u.pathname) ? 'max-age=600' : 'no-store', 'content-length': Buffer.byteLength(b) }); res.end(req.method === 'HEAD' ? undefined : b); };
  try {
    if (!/^(127\.0\.0\.1|localhost)(:|$)/.test(req.headers.host || '')) return send(403, 'text/plain', '');
    if (u.pathname === '/app/' ) return send(200, type('.html'), fs.readFileSync(path.join(here, 'index.html')));
    if (u.pathname === '/app/state') { if (u.searchParams.has('again')) getIslands(); return send(200, type('.json'), JSON.stringify(state)); }
    if (u.pathname === '/app/log' && req.method === 'POST') { say('player: ' + String(await body(req)).slice(0, 4000).replace(/\s+/g, ' ')); return send(200, 'text/plain', ''); }
    if (u.pathname.startsWith('/app/')) { const f = path.join(here, path.normalize(decodeURIComponent(u.pathname.slice(5)))); if (!f.startsWith(here) || !fs.existsSync(f)) return send(404, 'text/plain', ''); return send(200, type(f), fs.readFileSync(f)); }
    if (!zip) return send(503, 'text/plain', '');
    const name = nameOf(u.pathname), own = PopSite.own(name); if (own && fs.existsSync(path.join(here, own))) return send(200, 'application/x-shockwave-flash', fs.readFileSync(path.join(here, own))); if (!name || name === 'index.html' || name === 'index.php') { res.writeHead(302, { location: '/base.php' }); return res.end(); }
    const b = zip.get(ROOT + name); if (!b) { if (!missing.has(name)) { missing.add(name); say('missing ' + req.method + ' /' + name + u.search); } return send(404, 'text/plain', ''); }
    if (!name.endsWith('.php')) return send(200, type(name), name.endsWith('.swf') ? movie(name, b) : b);
    const post = req.method === 'POST' ? Object.fromEntries(new URLSearchParams(String(await body(req)))) : null, q = Object.fromEntries(u.searchParams); if (name === 'base.php') say('scene ' + req.method + ' ' + u.search + ' ' + JSON.stringify(post || q)); const p = program(name, String(b), q, post); send(200, p.type, p.text);
  } catch (e) { say('error ' + req.url + ': ' + e.stack); send(500, 'text/plain', ''); }
});
function show() {
  const url = `http://127.0.0.1:${PORT}/app/`; if (process.argv.includes('--no-window')) return; if (process.platform !== 'win32') return say(url);
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean).map((d) => d + '/Microsoft/Edge/Application/msedge.exe').find((f) => fs.existsSync(f)); if (!edge) { spawn('cmd', ['/c', 'start', '', url], { detached: true }); return; }
  const w = spawn(edge, ['--app=' + url, '--user-data-dir=' + path.join(data, 'window'), '--no-first-run', '--no-default-browser-check', '--window-size=1280,860', '--force_high_performance_gpu', '--autoplay-policy=no-user-gesture-required']); w.on('exit', () => { say('window closed'); setTimeout(() => process.exit(0), 300); });
}
server.on('error', (e) => { if (e.code === 'EADDRINUSE') { say('already running'); show(); } else throw e; }); server.listen(PORT, '127.0.0.1', () => { say('ready'); getIslands(); show(); });
