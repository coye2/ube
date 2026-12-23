// Render a captured frame with the WebGL2 renderer in headless Chrome (SwiftShader) and save it as PNG.
// usage: node test/gl-frame.mjs <capture dir with fifo.bin gxstate.bin ram.bin> <out.png> [scale]
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
const [capDir, outPng, scale = '1', stopAtCopy = '0'] = process.argv.slice(2);
const root = new URL('..', import.meta.url).pathname;
const page = `<!doctype html><canvas id=c></canvas><script type=module>
import { GXGL } from '/src/gx-gl.js';
const get = async (n) => new Uint8Array(await (await fetch('/cap/' + n)).arrayBuffer());
const [fifo, state, ram] = await Promise.all([get('fifo.bin'), get('gxstate.bin'), get('ram.bin')]);
const gl = document.getElementById('c').getContext('webgl2', { preserveDrawingBuffer: true });
try { const g = new GXGL(ram, state, gl, { scale: ${+scale} }); const t0 = performance.now(); g.reset(state);
  if (${+stopAtCopy} > 0) { let n = 0; const oc = g.efbCopy.bind(g); g.efbCopy = (v) => { if (!((v >>> 14) & 1) && ++n === ${+stopAtCopy}) { g.flush(); g.present(0, 0, g.W, g.H); throw 'stop'; } return oc(v); }; }
  if (${+stopAtCopy} < 0) { let n = 0; const od = g.draw.bind(g); g.draw = (...a) => { od(...a); if (++n === ${-stopAtCopy}) { g.flush(); g.present(0, 0, g.W, g.H); throw 'stop'; } }; }
  try { g.run(fifo); } catch (e) { if (e !== 'stop') throw e; } gl.finish();
  window.result = { ms: Math.round(performance.now() - t0), stats: g.stats, err: gl.getError(), png: document.getElementById('c').toDataURL('image/png') };
} catch (e) { window.result = { error: String(e.stack || e) }; }
</script>`;
const srv = createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page); }
  try {
    const f = u.startsWith('/cap/') ? capDir + '/' + u.slice(5) : root + u, body = readFileSync(f);
    res.writeHead(200, { 'content-type': u.endsWith('.js') ? 'text/javascript' : 'application/octet-stream' }); res.end(body);
  } catch { res.writeHead(404); res.end(); }
}).listen(8799);
const chrome = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--remote-debugging-port=9334', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target;
for (let k = 0; k < 50 && !target; k++) { await sleep(200); try { target = (await (await fetch('http://127.0.0.1:9334/json/list')).json()).find((t) => t.type === 'page'); } catch {} }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r));
let id = 0; const pending = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); pending.get(m.id)?.(m); };
const send = (method, params = {}) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
await send('Page.navigate', { url: 'http://127.0.0.1:8799/' });
let r;
for (let k = 0; k < 300 && !r; k++) { await sleep(300); r = (await send('Runtime.evaluate', { expression: 'window.result', returnByValue: true })).result?.result?.value; }
ws.close(); chrome.kill(); srv.close();
if (!r || r.error) { console.log(r?.error ?? 'timeout'); process.exit(1); }
writeFileSync(outPng, Buffer.from(r.png.split(',')[1], 'base64'));
console.log(JSON.stringify({ ms: r.ms, glError: r.err, ...r.stats }));
