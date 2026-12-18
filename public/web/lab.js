// SPDX-License-Identifier: GPL-2.0-or-later
// Ube Lab: hands-free testing. Open Ube with ?lab, tap Start once, and leave the phone on. The page asks this
// site's Worker for the next queued test (/__ube/next), boots the game with that test's settings without any
// input (Mario Kart plays its own demo race), measures it, sends reports to the Worker (/__ube/report, stored in
// the owner's Cloudflare D1) and moves on. A test that freezes is recorded as such and the page reloads itself.
import { listGames, gameFile } from '../ube/store.js';
import { asIsoBlob } from '../ube/ciso-blob.js';
import { unlockAudio } from '../audio/audio.js';

const q = new URLSearchParams(location.search);
if (q.has('lab')) start();

function start() {
  const box = document.createElement('div');
  box.id = 'ubelab';
  box.style.cssText = 'position:fixed;z-index:200;left:8px;right:8px;top:max(8px,env(safe-area-inset-top));padding:10px 12px;border-radius:12px;'
    + 'background:#120d19e6;color:#efeaff;font:13px/1.35 system-ui;box-shadow:0 8px 24px #0008;pointer-events:auto';
  document.body.appendChild(box);
  const say = (html) => { box.innerHTML = '<b>Ube Lab</b> · ' + html; };
  const resumed = q.has('resume');
  let wake = null;
  const keepAwake = async () => { try { wake = await navigator.wakeLock?.request('screen'); } catch { wake = null; } };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && wake?.released !== false) keepAwake(); });

  const go = async (event) => {
    if (event) unlockAudio(event);
    await keepAwake();
    loop(say).catch((e) => say('stopped: ' + (e.message || e)));
  };
  if (resumed) { say('resuming…'); go(); return; }
  say('tests run by themselves. Tap <b>Start</b>, then leave the phone on and this screen open.'
    + ' <button id="ubelabgo" style="margin-left:6px;padding:6px 14px;border-radius:999px;border:0;background:#7c6cf0;color:#fff;font:600 13px system-ui">Start</button>');
  box.querySelector('#ubelabgo').addEventListener('click', (e) => { go(e); }, { once: true });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loop(say) {
  let carried = null;
  try { carried = q.has('job') ? JSON.parse(q.get('job')) : null; } catch { carried = null; }
  for (;;) {
    let job = {};
    while (document.visibilityState !== 'visible') await sleep(2000);   // tests only run with Safari on screen
    if (carried) { job = carried; carried = null; }
    else {
      try { job = await (await fetch('/__ube/next', { cache: 'no-store' })).json(); } catch { /* offline: try again */ }
      if (!job.id) { say('waiting for the next test… (checks every 15 s)'); await sleep(15000); continue; }
      // the core is chosen when the page starts: for another core, reload with it and carry the test over
      const want = job.params?.core === 'shipped' ? 'shipped' : 'next', have = q.get('core') === 'shipped' ? 'shipped' : 'next';
      if (want !== have) {
        location.replace('/?lab=1&resume=1' + (want === 'shipped' ? '&core=shipped' : '') + '&job=' + encodeURIComponent(JSON.stringify(job)));
        return;
      }
    }
    const r = await runJob(job, say);
    try { await fetch('/__ube/done', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: job.id, result: r }) }); } catch { /* recorded in the report anyway */ }
    // every test starts from a fresh page and emulator: a second boot in the same page runs slower, so results would mix
    say(`test ${job.id}: ${r.outcome}. Next test…`); await sleep(1500); location.replace('/?lab=1&resume=1'); return;
  }
}

async function runJob(job, say) {
  const p = job.params || {}, gcw = window.gcw, $ = (id) => document.getElementById(id);
  // settings for this test
  const ov = (window.ubeOverrides ||= {});
  for (const k of Object.keys(ov)) delete ov[k];
  for (const k of ['oc', 'jitoff', 'ini', 'tune']) if (p[k] != null) ov[k] = p[k];
  if (p.dual != null) $('dual').checked = !!Number(p.dual);
  if (p.cpu != null) $('cpu').value = String(p.cpu);
  if (p.ir != null) $('ir').value = String(p.ir);
  if (p.uncap != null) $('uncap').checked = !!Number(p.uncap);
  // the game: by disc ID (e.g. GM4E01), else the first in the library
  const games = listGames();
  const g = games.find((x) => x.gameId === p.game) || games[0];
  if (!g) return { outcome: 'no game in the library' };
  const name = `${g.title}.${g.ext}`;
  const file = await asIsoBlob(await gameFile(g));
  const intro = $('intro'); if (intro) intro.hidden = true;
  document.body.classList.add('playing');
  const seconds = Math.max(30, Math.min(600, Number(p.seconds) || 150));
  await window.ubeReport?.('job-start', { job });
  gcw.load(file, name);

  const speeds = [], fpss = [];
  let zero = 0, ran = false, outcome = 'ok', hidden = 0;
  const t0 = performance.now();
  for (;;) {
    await sleep(1000);
    const i = gcw.instances[0], el = (performance.now() - t0) / 1000;
    const running = i?.ready && i.state() === 2, sp = running ? (i.speed || 0) : 0;
    // Safari slows a page down hard while it is not on screen (another app, the screen locked): such a test
    // measures nothing useful, so it goes back in the queue
    if (document.visibilityState !== 'visible' || !document.hasFocus?.()) { if (++hidden >= 3) { outcome = 'interrupted'; break; } continue; }
    if (running && sp > 0.02) { ran = true; zero = 0; speeds.push(sp); fpss.push(i.fps || 0); }
    else if (ran) zero++;
    say(`test ${job.id} · ${Object.entries(p).map(([k, v]) => `${k} ${v}`).join(', ')} · ${Math.round(el)}/${seconds} s · speed ${Math.round(sp * 100)}%`);
    if (ran && zero >= 25) { outcome = 'froze'; break; }
    if (!ran && el > 120) { outcome = 'never started'; break; }
    if (el >= seconds) break;
  }
  const tail = speeds.slice(Math.floor(speeds.length * 0.3));   // skip boot and intro loading
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  const result = { outcome, seconds_measured: speeds.length, speed_avg: Math.round(avg(tail) * 100), speed_min: tail.length ? Math.round(Math.min(...tail) * 100) : 0,
    speed_max: tail.length ? Math.round(Math.max(...tail) * 100) : 0, fps_avg: Math.round(avg(fpss.slice(Math.floor(fpss.length * 0.3))) * 10) / 10 };
  await window.ubeReport?.('job-end', { job, result });
  return result;
}
