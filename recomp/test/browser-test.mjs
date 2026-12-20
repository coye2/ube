// End-to-end: open the PWA in headless Chrome with ?selftest and wait for the worker's result.
// Usage: node test/browser-test.mjs [url]   (serve the project folder first)
import { spawn } from 'node:child_process';
const url = process.argv[2] ?? 'http://localhost:8765/?selftest';
const chrome = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=9333', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target;
for (let k = 0; k < 50 && !target; k++) { await sleep(200); try { target = (await (await fetch('http://127.0.0.1:9333/json/list')).json()).find((t) => t.type === 'page'); } catch {} }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pending = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); pending.get(m.id)?.(m); };
const send = (method, params = {}) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true })).result?.result?.value;
await send('Page.navigate', { url });
let res;
for (let k = 0; k < 100; k++) {
  await sleep(200);
  res = await ev(`(() => { const s = document.querySelector('#status'); return s && { cls: s.className, text: s.textContent, out: document.querySelector('#out')?.innerText } })()`);
  if (res && (res.cls === 'ok' || res.cls === 'err')) break;
}
console.log(JSON.stringify(res, null, 1));
ws.close(); chrome.kill();
process.exit(res?.cls === 'ok' ? 0 : 1);
