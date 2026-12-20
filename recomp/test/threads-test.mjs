// Node: two guest threads in two worker_threads, ping-pong through SDK-style context switches.
import { Worker } from 'node:worker_threads';
import { pingPong } from './threads-prog.js';
const spawn = () => {
  const wk = new Worker(new URL('./thread-node.mjs', import.meta.url)), o = { postMessage: (m) => wk.postMessage(m), terminate: () => wk.terminate() };
  wk.on('message', (data) => o.onmessage?.({ data })); wk.on('error', (e) => o.onerror?.(e)); return o;
};
const r = await pingPong(spawn);
console.log(r.line); process.exit(r.ok ? 0 : 1);
