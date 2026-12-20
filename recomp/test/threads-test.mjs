// Node: guest threads in worker_threads, ping-pong through SDK-style context switches,
// then again with video interrupts taken while the current context is an "idle" context.
import { Worker } from 'node:worker_threads';
import { pingPong } from './threads-prog.js';
const spawn = () => {
  const wk = new Worker(new URL('./thread-node.mjs', import.meta.url)), o = { postMessage: (m) => wk.postMessage(m), terminate: () => wk.terminate() };
  wk.on('message', (data) => o.onmessage?.({ data })); wk.on('error', (e) => o.onerror?.(e)); return o;
};
const a = await pingPong(spawn), b = await pingPong(spawn, true);
console.log(a.line); console.log(b.line); process.exit(a.ok && b.ok ? 0 : 1);
