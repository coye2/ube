// Guest threads: one worker per OS context, all sharing the guest's linear memory. Exactly one
// worker runs at a time (the CPU is single core); a context load hands the CPU to the worker that
// owns the context (which resumes exactly where it paused) or starts a worker for a new thread.
//
// Coordinator: runThreaded() in the compile worker. Thread workers: threadMain() (thread-worker.js
// in the browser, test/thread-node.mjs in Node). spawn() creates a worker object with
// postMessage / onmessage / terminate.
import { S_RUN, S_THR, HWS_BASE, STATE, S_TICK } from './ppc.js';
import { Runtime } from './runtime.js';
import { makeReport } from './boot.js';

export class Stop extends Error {}

export function runThreaded(rt, entry, { seconds = 5, tickEvery = 200000, spawn, file = null, hostSc = false, stopWhen = null }) {
  return new Promise((resolve) => {
    const ctrl = new Int32Array(rt.memory.buffer, 0, 0x2000 / 4), workers = [], start = Date.now();
    const base = { memory: rt.memory, modules: rt.modules, list: rt.list, textRanges: rt.textRanges, t0: rt.t0, start, seconds, tickEvery, file, hostSc };
    let done = false;
    const finish = (reason) => {
      if (done) return; done = true;
      rt.loadShared();
      const r = makeReport(rt, reason, Date.now() - start);
      r.workers = workers.length; r.switches = rt.switches ?? 0; // keep makeReport's OS thread dump in r.threads
      workers.forEach((w) => w.terminate());
      resolve(r);
    };
    const add = (ctx, pc) => {
      const id = workers.length, w = spawn();
      workers.push(w);
      w.onmessage = ({ data: m }) => {
        if (m.spawn) add(m.spawn.ctx, m.spawn.pc);
        else if (m.stop !== undefined) finish(m.stop);
      };
      w.onerror = (e) => finish(`thread worker error: ${e.message ?? e}`);
      w.postMessage({ ...base, id, ctx, startPc: pc });
    };
    for (let k = 0; k < 120; k++) ctrl[S_THR / 4 + k] = 0;
    rt.dv.setUint32(HWS_BASE, 0, true);
    rt.dv.setInt32(STATE + S_TICK, tickEvery, true); // first tick after tickEvery loop iterations (interrupts, time limit)
    rt.saveShared();
    Atomics.store(ctrl, S_RUN / 4, 0);
    add(0, entry);
    setTimeout(() => finish('timeout: no thread finished the run (all waiting?)'), (seconds + 4) * 1000);
    if (stopWhen) { const t = setInterval(() => { if (done) clearInterval(t); else if (stopWhen()) { clearInterval(t); finish('frame captured'); } }, 50); }
  });
}

// Body of a thread worker. post(msg) sends to the coordinator; makeDisc(file) -> sync disc reader.
export function threadMain(m, post, makeDisc) {
  const rt = new Runtime({ memory: m.memory, t0: m.t0, onUnimpl: (pc, w) => { throw new Stop(w ? `unsupported instruction ${w.toString(16).padStart(8, '0')} at ${pc.toString(16)}` : `jump to non-code address ${pc.toString(16)}`); } });
  rt.textRanges = m.textRanges;
  rt.attach(m.modules, m.list);
  if (m.file && makeDisc) rt.hw.disc = makeDisc(m.file);
  rt.threads = { id: m.id, spawn: (ctx, pc) => post({ spawn: { ctx, pc } }) };
  rt.interrupts = true; rt.tickEvery = m.tickEvery;
  rt.onTick = () => {
    const t = Date.now() - m.start;
    if (t > m.seconds * 1000) throw new Stop('time limit');
    const sec = Math.floor(t / 1000);
    if (!rt.lean && sec > (rt.lastSnap ?? -1)) { // one timeline entry per second: graphics bytes, disc reads, switches, interrupts, retraces
      rt.lastSnap = sec;
      (rt.timeline ??= []).push([sec, rt.hw.fifoBytes, rt.hw.log.get('W cc00601c') ?? 0, rt.switches ?? 0, [...(rt.excByVec ?? [])].reduce((n, [, c]) => n + c, 0), rt.hw.retraces ?? 0]);
    }
  };
  if (m.hostSc) rt.sc = () => { throw new Stop('guest sc (test done)'); };
  if (m.ctx) { rt.myCtx = m.ctx; rt.registerCtx(m.ctx); }
  else { const cur = rt.read32(0x800000d4); if (cur) { rt.myCtx = cur; rt.registerCtx(cur); } } // boot thread: OS current context, if set
  if (m.id > 0) Atomics.compareExchange(rt.ctrl, S_RUN / 4, -2, m.id); // a freshly spawned thread runs next
  rt.waitTurn();
  rt.loadShared();
  let pc = m.startPc, reason;
  try {
    for (let n = 0; n < 1000 && pc; n++) {
      rt.setResume(0);
      rt.icall(pc);
      const r = rt.getResume();
      if (r) { pc = r; rt.lossySwitches = (rt.lossySwitches ?? 0) + 1; continue; } // continuation not on our stack: restart there
      pc = rt.spr('LR') >>> 0;                                                      // thread function returned
    }
    reason = 'thread finished';
  } catch (e) { reason = e instanceof Stop ? e.message : `${e.name}: ${e.message}`; }
  rt.saveShared();
  post({ stop: reason });
}
