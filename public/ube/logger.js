// Ube's master logger: records launch settings, device, every engine status line, errors, button presses,
// and a once-a-second sample of video, sound and main-thread health. It saves itself every few seconds, so
// the report survives a freeze or a reload and can be copied later from Settings.
const KEY = 'ube.lastReport';
const MAX_EVENTS = 600;
const MAX_SAMPLES = 240; // four minutes of once-a-second samples

const t0 = performance.now();
const stamp = () => {
  const s = (performance.now() - t0) / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
};
const r1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : n);

export class Logger {
  constructor(header = {}) {
    this.header = { started: new Date().toISOString(), ...header };
    this.events = [];
    this.samples = [];
    this.counts = {};
    this.savedAt = 0;
    this.dirty = false;
  }

  log(cat, msg) {
    const line = `${stamp()} [${cat}] ${String(msg).replace(/\s+/g, ' ').slice(0, 400)}`;
    const last = this.events[this.events.length - 1];
    // Collapse repeats so a noisy loop cannot push everything else out.
    if (last && last.line === line.slice(line.indexOf(' ') + 1)) { last.n += 1; last.at = stamp(); }
    else this.events.push({ at: stamp(), line: line.slice(line.indexOf(' ') + 1), n: 1 });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.counts[cat] = (this.counts[cat] || 0) + 1;
    this.dirty = true;
    this.maybeSave();
  }

  sample(row) {
    this.samples.push({ at: stamp(), ...row });
    if (this.samples.length > MAX_SAMPLES) this.samples.shift();
    this.dirty = true;
    this.maybeSave();
  }

  maybeSave(force) {
    const now = performance.now();
    if (!this.dirty || (!force && now - this.savedAt < 3000)) return;
    this.savedAt = now; this.dirty = false;
    try { localStorage.setItem(KEY, this.text()); } catch { /* storage full: keep going */ }
  }

  text() {
    const h = Object.entries(this.header).map(([k, v]) => `${k}: ${v}`).join('\n');
    const counts = Object.entries(this.counts).map(([k, v]) => `${k} ${v}`).join(', ');
    const ev = this.events.map((e) => `${e.at} ${e.line}${e.n > 1 ? ` (×${e.n})` : ''}`).join('\n');
    const cols = this.samples.length ? Object.keys(this.samples[this.samples.length - 1]) : [];
    const rows = this.samples.map((s) => cols.map((c) => (s[c] ?? '')).join(' ')).join('\n');
    return `UBE REPORT\n${h}\nsaved: ${new Date().toISOString()}\ncounts: ${counts}\n\n== EVENTS ==\n${ev}\n\n== EVERY SECOND ==\n${cols.join(' ')}\n${rows}\n`;
  }
}

export const lastReport = () => { try { return localStorage.getItem(KEY) || ''; } catch { return ''; } };
export { r1 };
