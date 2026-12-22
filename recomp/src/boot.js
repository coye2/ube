// Boot probe: sets up low memory the way the GameCube boot ROM leaves it, runs the game from its
// entry point for a few seconds against the hardware model, and reports what happened.
import { STATE, S, decode } from './ppc.js';
import { blockName } from './hw.js';

class Stop extends Error {}

// disc: { read(a, b) -> Promise<Uint8Array> }, header: first 0x440 bytes of the disc
export async function setupLowMemory(rt, disc, header) {
  const w32 = (a, v) => rt.dv.setUint32(rt.physOf(a), v >>> 0);
  rt.u8.set(header.subarray(0, 0x20), rt.physOf(0x80000000));          // game ID, maker, disc, version
  w32(0x80000020, 0x0d15ea5e); w32(0x80000024, 1); w32(0x80000028, 0x01800000); w32(0x8000002c, 3);
  w32(0x800000f8, 162000000); w32(0x800000fc, 486000000);                 // bus / CPU clock
  w32(0x800000cc, 0); w32(0x800000d0, 0x01000000);                        // NTSC, 16 MiB ARAM
  const hv = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const fstOff = hv.getUint32(0x424), fstSize = hv.getUint32(0x428), fstMax = hv.getUint32(0x42c);
  let arenaHi = 0x81800000;
  if (fstSize && fstSize < 0x400000) {
    const fstAddr = (0x81800000 - Math.max(fstSize, fstMax) - 0x20) & ~31;
    rt.u8.set(await disc.read(fstOff, fstOff + fstSize), rt.physOf(fstAddr));
    w32(0x80000038, fstAddr); w32(0x8000003c, Math.max(fstSize, fstMax)); arenaHi = fstAddr;
  }
  w32(0x80000034, arenaHi);
  rt.spr('MSR', 0x00002032); // FP available, MMU on, recoverable
}

export function runProbe(rt, entry, { seconds = 5, tickEvery = 200000 } = {}) {
  const t0 = Date.now(), unimpl = [];
  rt.interrupts = true; rt.tickEvery = tickEvery; rt.dv.setInt32(STATE + 0x1800, tickEvery, true);
  rt.onTick = () => { if (Date.now() - t0 > seconds * 1000) throw new Stop('time limit'); };
  rt.onUnimpl = (pc, w) => { unimpl.push([pc, w]); throw new Stop(w ? `unsupported instruction ${w.toString(16).padStart(8, '0')} at ${pc.toString(16)}` : `jump to non-code address ${pc.toString(16)}`); };
  let reason;
  try { rt.call(entry); reason = 'entry function returned'; }
  catch (e) { reason = e instanceof Stop ? e.message : `${e.name}: ${e.message}`; }
  return makeReport(rt, reason, Date.now() - t0);
}

export function makeReport(rt, reason, ms) {
  const hw = rt.hw.summary(12);
  // disassemble the hottest loop so a stall can be diagnosed from one screenshot
  const hotPc = [...rt.hot].sort((a, b) => b[1] - a[1])[0]?.[0], loop = [];
  if (hotPc !== undefined) for (let a = hotPc - 8; a < hotPc + 40; a += 4) {
    const i = decode(rt.read32(a), a);
    const arg = i.target !== undefined ? i.target.toString(16) : i.op?.startsWith('m') && i.op.endsWith('spr') ? 'spr ' + i.spr : `r${i.d} r${i.a} ${i.simm}`;
    loop.push([(a >>> 0).toString(16) + (a === hotPc ? ' ◀' : ''), i.op ?? '?', arg]);
  }
  // stack trace of the thread that was running: LR, then the saved LRs along the r1 back chain
  const stack = [(rt.spr('LR') >>> 0).toString(16)];
  for (let sp = rt.reg(1) >>> 0, n = 0; n < 16 && sp >= 0x80000000 && sp < 0x81800000; n++) {
    const next = rt.read32(sp) >>> 0; if (!next || next <= sp || next >= 0x81800000) break;
    stack.push((rt.read32(next + 4) >>> 0).toString(16)); sp = next;
  }
  // what each stack frame was calling, and any text the code just before the call points at (panic messages, file names)
  const str = (a) => { let t = ''; for (let k = 0; k < 96; k++) { const c = rt.u8[rt.physOf(a + k)]; if (!c) break; if (c < 32 || c > 126) return null; t += String.fromCharCode(c); } return t.length >= 3 ? t : null; };
  const describe = (h) => {
    const ret = parseInt(h, 16), call = decode(rt.read32(ret - 4), ret - 4), hi = {}, found = [];
    for (let a = ret - 4 * 28; a < ret; a += 4) {
      const i = decode(rt.read32(a), a);
      if (i.op === 'addis' && i.a === 0) hi[i.d] = i.simm << 16;
      else if ((i.op === 'addi' || i.op === 'ori') && hi[i.a] !== undefined) {
        const addr = (hi[i.a] + (i.op === 'ori' ? i.uimm : i.simm)) >>> 0, t = addr >= 0x80000000 && addr < 0x81800000 ? str(addr) : null;
        if (t && !found.includes(t)) found.push(t);
      } else if (i.op === 'addi' && i.a === 13 || i.op === 'addi' && i.a === 2) {           // small-data strings (r13/r2 relative)
        const addr = (rt.reg(i.a) + i.simm) >>> 0, t = addr >= 0x80000000 && addr < 0x81800000 ? str(addr) : null;
        if (t && !found.includes(t)) found.push(t);
      }
    }
    return `${h}: ${call.op === 'b' && call.lk ? 'bl ' + call.target.toString(16) : call.op ?? '?'}${found.length ? ' · "' + found.join('" "') + '"' : ''}`;
  };
  const calls = stack.filter((h) => h !== '0').map(describe);
  // every OS thread (active list at 0x800000DC, SDK OSThread layout): state, priority, where it sleeps, its call chain
  const threads = [];
  try {
    const ok = (a) => a >= 0x80000000 && a < 0x81800000;
    const ST = { 1: 'ready', 2: 'running', 4: 'waiting', 8: 'moribund' };
    for (let t = rt.read32(0x800000dc) >>> 0, n = 0; ok(t) && n < 32; t = rt.read32(t + 0x2fc) >>> 0, n++) {
      const st = rt.dv.getUint16(rt.physOf(t + 0x2c8)), pri = rt.read32(t + 0x2d0) | 0, q = rt.read32(t + 0x2dc) >>> 0;
      const chain = [(rt.read32(t + 0x198) >>> 0).toString(16), (rt.read32(t + 0x84) >>> 0).toString(16)];
      for (let sp = rt.read32(t + 4) >>> 0, k = 0; k < 10 && ok(sp); k++) { const nx = rt.read32(sp) >>> 0; if (!ok(nx) || nx <= sp) break; chain.push((rt.read32(nx + 4) >>> 0).toString(16)); sp = nx; }
      const lk = (o) => (rt.read32(t + o) >>> 0).toString(16);
      threads.push({ thread: t.toString(16), state: ST[st] ?? st, priority: pri, waitQueue: q ? q.toString(16) : '-', links: `queue next ${lk(0x2e0)} prev ${lk(0x2e4)} · suspend ${rt.read32(t + 0x2cc) | 0} · base pri ${rt.read32(t + 0x2d4) | 0}`, chain: chain.filter((h, i) => h !== '0' && (i < 2 || true)).map(describe) });
    }
  } catch {}
  // disc reads, named with the game's own file table (FST, pointed to by 0x80000038)
  const files = [];
  try {
    const fst = rt.read32(0x80000038) >>> 0, n = rt.read32(fst + 8) >>> 0, strs = fst + n * 12;
    const name = (o) => { let t = ''; for (let k = 0; k < 64; k++) { const c = rt.u8[rt.physOf(strs + o + k)]; if (!c) break; t += String.fromCharCode(c); } return t; };
    const walk = (first, end, dir) => { for (let i = first; i < end && i < n;) {
      const w0 = rt.read32(fst + i * 12) >>> 0, a = rt.read32(fst + i * 12 + 4) >>> 0, b = rt.read32(fst + i * 12 + 8) >>> 0, nm = dir + name(w0 & 0xffffff);
      if (w0 >>> 24) { walk(i + 1, b, nm + '/'); i = b; } else { files.push([a, b, nm]); i++; } } };
    if (fst >= 0x80000000 && fst < 0x81800000 && n > 1 && n < 100000) walk(1, n, '');
  } catch {}
  const fileOf = (off) => { const f = files.find(([o, len]) => off >= o && off < o + len); return f ? `${f[2]}+${(off - f[0]).toString(16)}` : `(no file) ${off.toString(16)}`; };
  const di = rt.hw.diLog ?? [];
  const diByFile = new Map(); for (const [off, len] of di) if (off >= 0) { const k = fileOf(off).split('+')[0]; diByFile.set(k, (diByFile.get(k) ?? 0) + len); }
  const discReads = { total: di.length, files: [...diByFile].map(([f, b]) => `${f} ${b} bytes`), last: di.slice(-24).map(([off, len, mar, head]) => off < 0 ? `command ${len.toString(16)}` : `${fileOf(off)} len ${len.toString(16)} -> ${(mar >>> 0).toString(16)} [${head}]`), fstFiles: files.length };
  const halted = loop.some((r) => r[0].endsWith('◀')) && loop.findIndex((r) => r[1] === 'sync') >= 0 && loop.filter((r) => r[1] === 'ori').length >= 2;
  return {
    reason: halted && reason === 'time limit' ? 'game halted itself (OSPanic / PPCHalt)' : reason, stack, calls, discReads, threads,
    switchLog: rt.switchLog ?? [],
    scheduler: (() => { const r13 = rt.reg(13) >>> 0, h = (v) => (v >>> 0).toString(16), w = (a) => h(rt.read32(a));
      return `r13 ${h(r13)} · word@r13-26288 ${w(r13 - 26288)} (neighbours ${[-16, -12, -8, -4, 4, 8, 12, 16].map((d) => w(r13 - 26288 + d)).join(' ')}) · current thread ${w(0x800000e4)} · current ctx ${w(0x800000d4)} · active list ${w(0x800000dc)}..${w(0x800000e0)}`; })(), dspMail: (rt.hw.dspLog ?? []).map((m) => m.toString(16)), console: (rt.hw.console ?? '').slice(-3000), ms, ticks: rt.ticks, loop, timeBase: Math.round(rt.timeBase()),
    exceptions: [...(rt.excByVec ?? [])].map(([v, n]) => [v.toString(16), n]), timeline: rt.timeline ?? [], rfiJumps: rt.rfiJumps ?? 0, rfiLog: rt.rfiLog ?? [], lastCalls: (rt.callLog ?? []).map((a) => (a >>> 0).toString(16)), lossySwitches: rt.lossySwitches ?? 0, retraces: rt.hw.retraces ?? 0,
    hot: [...rt.hot].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([pc, n]) => [pc.toString(16), n]),
    hwBlocks: hw.blocks, hwTop: hw.top.map(([k, n]) => [k, blockName(parseInt(k.slice(2), 16)), n]), fifoBytes: hw.fifoBytes, gx: hw.gx, events: hw.events, piCause: (rt.hw.word(0xcc003000) >>> 0).toString(16),
    fragments: rt.fragments ?? 0, pc: { lr: rt.spr('LR').toString(16), msr: rt.spr('MSR').toString(16), r1: (rt.reg(1) >>> 0).toString(16) },
  };
}

// Per-thread dump + CPU→DSP mail lines for the phone report. Mail is printed even when empty.
export function probeWaitText(p) {
  const L = [];
  if (Array.isArray(p.threads) && p.threads.length) {
    L.push('Threads:\n' + p.threads.map((t) => `  ${t.thread} ${t.state} pri ${t.priority} queue ${t.waitQueue} · ${t.links ?? ''}\n` + t.chain.map((c) => '      ' + c).join('\n')).join('\n'));
  }
  const mail = Array.isArray(p.dspMail) ? p.dspMail : [];
  L.push('CPU→DSP mail: ' + (mail.length ? mail.join(' ') : '(none)'));
  if (p.scheduler) L.push('Scheduler: ' + p.scheduler);
  if (p.gx) { const g = p.gx; L.push(`GX: ${g.bytes} bytes, ${g.draws} draws / ${g.vertices} vertices, BP ${g.bp}, CP ${g.cp}, XF ${g.xf}, display lists ${g.lists}, draw-done ${g.drawDone}, screen copies ${g.xfbCopies ?? 0}, tokens ${g.tokens}, PE isr ${g.peIsr}, unknown bytes ${g.bad}${g.badOps?.length ? ' (' + g.badOps.join(' ') + ')' : ''}`); }
  if (p.switchLog?.length) L.push('Thread switch log:\n' + p.switchLog.map((x) => '  ' + x).join('\n'));
  return L.join('\n');
}
