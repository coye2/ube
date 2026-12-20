import { runSuite } from './suite.js';
const r = runSuite({ n: Number(process.argv[2] ?? 400), seed: Number(process.argv[3] ?? 12345) });
console.log(`\n${r.pass} passed, ${r.fail} failed (${r.ms} ms)`);
process.exit(r.fail ? 1 : 0);
