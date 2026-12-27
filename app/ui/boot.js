/* The home screen with its settings, the same on the phone, on the Xbox and in the PC app. o: play(address), full() or nothing, hint, before() on every start */
globalThis.PopOpen = (o) => {
  const $ = (i) => document.getElementById(i), set = (k, v) => { try { localStorage.setItem(k, v); } catch {} }, get = (k) => { try { return localStorage.getItem(k); } catch { return null; } }, last = PopTrip.last(), fresh = !PopTrip.has(); let h;
  const go = (to) => { o.before?.(); window.popAtHome = 0; const me = h; me.leave(); window.popArrived = () => { me.arrive(); window.popArrived = null; }; setTimeout(() => me.arrive(), 40000); setTimeout(() => o.play(to), 60); }, sound = () => { const v = !window.popMusicOff(); window.popMusicOff(v); h.mute(v); };
  const fullOn = () => !!document.fullscreenElement, credits = 'Fan-made. Not connected with Poptropica or its owners.';
  const settings = () => PopSheet(h.box, 'Settings', () => [
    ['Music', 'On this screen and on our own islands', !window.popMusicOff(), sound], ['Wide picture', 'Shows more of the island, edge to edge. Off: the old blue frame', get('popWide') !== '0', () => set('popWide', get('popWide') === '0' ? '1' : '0')],
    o.full && document.fullscreenEnabled && ['Full screen', '', fullOn(), () => { o.full(); }],
    !fresh && ['Skate Spillway', 'An early look at the next island: 14 places, 30 boards', '', (close) => { close(); go('/base.php?room=Harbor&island=Spillway&startup_path=gameplay'); }],
    !fresh && ['Make a new character', 'Replaces the one you have, and all its progress', '', (close) => { close(); setTimeout(() => PopSheet(h.box, 'Start over?', () => [['Keep my character', '', '', (c) => { c(); return false; }], ['Make a new one', 'Your islands, items and clothes will be gone', '', (c) => { c(); setTimeout(() => PopCloset({ make: true, isle: h.isle(), done: () => go(PopTrip.url(h.isle(), PopIslands.find((x) => x[0] === h.isle())[11])) }), 220); return false; }]]), 220); return false; }]], credits);
  $('home').hidden = true; window.popAtHome = 1; h = PopHome(document.body, { at: last?.island || (fresh ? 'Early' : 'Deadfall'), fresh, hint: o.hint, sound, set: settings, full: o.full && document.fullscreenEnabled ? () => { fullOn() ? document.exitFullscreen() : o.full(); } : null,
    wear: !fresh ? () => PopCloset({ isle: h.isle() }) : null, play: (to, w) => { if (fresh) return PopCloset({ make: true, isle: w[0], done: () => go(PopTrip.url(w[0], w[11])) }); go(to); } }); h.mute(window.popMusicOff()); if (!fresh || o.quiet) dispatchEvent(new Event('pop-home')); return h;
};
/* messages and loading, where a page has not its own */
document.addEventListener('DOMContentLoaded', () => { const h = document.getElementById('home'); if (h) { const l = PopTrip.has() && PopTrip.last(), w = l && PopIslands.find((x) => x[0] === l.island); if (w) PopTint(h, w); h.insertAdjacentHTML('afterbegin', PopWaves()); h.querySelector('.in').insertAdjacentHTML('afterbegin', PopName); PopFocus(h); } });
