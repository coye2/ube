// Phone probe report: after a threaded run, the text must include the OS thread dump
// and the CPU→DSP mail log (even when no mails were sent).
import { Worker } from 'node:worker_threads';
import { Runtime } from '../src/runtime.js';
import { runThreaded } from '../src/threads.js';
import { probeWaitText } from '../src/boot.js';
import { buildPingPong, CA, CB } from './threads-prog.js';

const spawn = () => {
  const wk = new Worker(new URL('./thread-node.mjs', import.meta.url)), o = { postMessage: (m) => wk.postMessage(m), terminate: () => wk.terminate() };
  wk.on('message', (data) => o.onmessage?.({ data })); wk.on('error', (e) => o.onerror?.(e)); return o;
};

function plantThreads(rt) {
  const w32 = (a, v) => rt.dv.setUint32(rt.physOf(a), v >>> 0);
  const w16 = (a, v) => rt.dv.setUint16(rt.physOf(a), v);
  w32(0x800000dc, CA);
  w32(CA + 0x2fc, CB); w32(CB + 0x2fc, 0);
  w16(CA + 0x2c8, 2); w32(CA + 0x2d0, 1); w32(CA + 0x2dc, 0);          // running, pri 1
  w16(CB + 0x2c8, 4); w32(CB + 0x2d0, 2); w32(CB + 0x2dc, 0x80300000); // waiting on a queue
}

async function runPlanted({ mail = null } = {}) {
  const { dol, threadB, handler } = buildPingPong(false);
  const rt = new Runtime({ shared: true });
  const info = rt.loadDolBytes(dol);
  rt.compileAll([threadB, handler]);
  rt.reg(1, 0x80400000); rt.spr('MSR', 0x1032);
  rt.dv.setUint32(rt.physOf(0x800000d4), CA);
  plantThreads(rt);
  if (mail != null) rt.hw.write(0xcc005000, 4, mail);
  const rep = await runThreaded(rt, info.entry, { seconds: 3, spawn, hostSc: true, tickEvery: 5000 });
  return { rep, text: probeWaitText(rep) };
}

let fail = 0;
const ok = (name, cond, got) => { if (!cond) { fail++; console.log('FAIL', name, got ?? ''); } };

const empty = await runPlanted();
ok('workers kept', empty.rep.workers === 2, empty.rep.workers);
ok('dump is array', Array.isArray(empty.rep.threads) && empty.rep.threads.length === 2, empty.rep.threads);
ok('empty mail line', empty.text.includes('CPU→DSP mail: (none)'), empty.text);
ok('dump in report', empty.text.includes('80100000 running pri 1 queue -') && empty.text.includes('80100400 waiting pri 2 queue 80300000'), empty.text);

const sent = await runPlanted({ mail: 0xdcd10002 });
ok('mail logged', sent.text.includes('CPU→DSP mail: dcd10002'), sent.text);
ok('dump still present', sent.text.includes('80100000 running pri 1 queue -'), sent.text);

console.log(fail ? `${fail} report tests failed` : 'report tests OK');
process.exit(fail ? 1 : 0);
