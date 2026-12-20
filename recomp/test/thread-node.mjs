// Node adapter for a thread worker (tests).
import { parentPort } from 'node:worker_threads';
import { threadMain } from '../src/threads.js';
parentPort.on('message', (m) => threadMain(m, (x) => parentPort.postMessage(x), null));
