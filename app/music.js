/* Music for our island Deadfall: every place has one, and fights and the Host have their own. Each file holds a second of its own end before the loop and a second of its start after it, so the loop has no seam. */
(() => {
  const L = { night: 87.273, fight: 51.892, pit: 80, final: 48, inn: 55.385, wild: 87.273, tower: 40, home: 51.429 }, AT = { hall: 'inn', inn: 'inn', dojo: 'inn', locker: 'inn', bamboo: 'wild', cliff: 'wild', temple: 'wild', spring: 'wild', landing: 'pit', underworks: 'pit', town: 'pit', climb: 'pit', tower: 'tower' }, VOL = .34, mem = (k, v) => { try { return v === undefined ? sessionStorage.getItem(k) : sessionStorage.setItem(k, v); } catch { return null; } }, keep = (k, v) => { try { return v === undefined ? localStorage.getItem(k) : localStorage.setItem(k, v); } catch { return null; } };
  const at = (k) => (new URLSearchParams(location.search).get(k) || '').toLowerCase(), here = () => window.popAtHome || at('island') === 'deadfall';   /* read anew each time: a phone changes rooms without loading the page again */
  let ac, now = null, off = keep('popMusicOff') === '1', boss = 0; const bufs = {};
  window.popMusic = (n) => { boss = n === 'final' ? 1 : 0; }; const want = () => off || document.hidden || !here() ? '' : window.popAtHome ? 'home' : window.popFighting?.() ? (boss ? 'final' : 'fight') : AT[at('room')] || 'night';
  const load = (n) => bufs[n] ||= fetch(`/app/music/${n}.mp3`).then((r) => { if (!r.ok) throw 0; return r.arrayBuffer(); }).then((b) => ac.decodeAudioData(b)).catch(() => { setTimeout(() => delete bufs[n], 5000); return null; });
  const pos = (o) => (o.p + ac.currentTime - o.t) % L[o.n];
  async function tick() {
    if (!ac || ac.state !== 'running') return; const n = want(); if (now && now.n !== n) { const o = now; now = null; mem('popMus_' + o.n, pos(o)); o.g.gain.setTargetAtTime(0, ac.currentTime, .18); setTimeout(() => o.s.stop(), 1200); }
    if (now) { mem('popMus_' + n, pos(now)); return; } if (!n) return; const b = await load(n); if (!b || now || want() !== n) return;
    const s = ac.createBufferSource(), g = ac.createGain(), p = n === 'fight' || n === 'final' ? 0 : (+mem('popMus_' + n) || 0) % L[n]; s.buffer = b; s.loop = true; s.loopStart = 1; s.loopEnd = 1 + L[n]; g.gain.value = 0; g.gain.setTargetAtTime(VOL, ac.currentTime, p ? .35 : .05); s.connect(g).connect(ac.destination); s.start(0, 1 + p); now = { n, s, g, p, t: ac.currentTime };
    if (n !== 'fight' && n !== 'home') load('fight');
  }
  const start = () => { if (!ac && !here()) return; ac ||= new (window.AudioContext || window.webkitAudioContext)(); if (ac.state !== 'running') ac.resume().then(tick).catch(() => {}); else tick(); };
  addEventListener('DOMContentLoaded', start);
  for (const e of ['pointerdown', 'pointerup', 'touchend', 'keydown']) addEventListener(e, start, true); document.addEventListener('visibilitychange', tick); addEventListener('pagehide', () => { if (now) mem('popMus_' + now.n, pos(now)); }); setInterval(() => { if (ac && ac.state !== 'running' && navigator.getGamepads?.().some((g) => g?.buttons.some((b) => b.pressed))) start(); tick(); }, 250); window.popMusicOff = (v) => { if (v !== undefined) { off = v; keep('popMusicOff', off ? '1' : '0'); start(); } return off; }; window.popMusicNow = () => (ac?.state || 'none') + ' ' + (now ? now.n + ' ' + pos(now).toFixed(1) : '-');
})();
