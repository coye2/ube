// Ube's touch controller: one gesture pad plus a few keys, turned into a GameCube pad state.
// Drag = analog stick (it starts wherever your thumb lands), tap = A, touch and hold = A held,
// swipe = B (up/down can differ), two-finger drag = C-stick or D-pad. Everything is remappable.

const MOVE_SLOP = 12;      // px before a touch counts as a drag
const HOLD_MS = 220;       // a still touch longer than this is "hold"
const SWIPE_MS = 260;      // a swipe is quick…
const SWIPE_MIN = 38;      // …and travels at least this far
const TAP_PULSE = 90;      // ms a tapped button stays down (a few frames)

export class TouchController {
  constructor({ pad, keys, profile, stickRadius = 66, vibrate = true }) {
    this.pad = pad;
    this.profile = profile;
    this.radius = stickRadius;
    this.vibrate = vibrate;
    this.keysDown = new Set();       // from on-screen keys
    this.pulses = new Map();         // action -> release time
    this.held = new Set();           // actions held by a gesture
    this.stick = { x: 0, y: 0 };     // -1..1
    this.cstick = { x: 0, y: 0 };
    this.dpad = new Set();
    this.pointers = new Map();
    this.primary = null;
    this.ring = pad.querySelector('.ring.main');
    this.cring = pad.querySelector('.ring.c');
    this.bindPad();
    for (const key of keys) this.bindKey(key);
  }

  setProfile(p) { this.profile = p; }
  setRadius(r) { this.radius = r; }

  buzz() { if (this.vibrate) navigator.vibrate?.(8); }

  pulse(action) {
    if (!action || action === 'none') return;
    this.pulses.set(action, performance.now() + TAP_PULSE);
    this.buzz();
  }

  flash(x, y, label, cls) {
    const el = document.createElement('div');
    el.className = `flash ${cls}`; el.textContent = label;
    el.style.left = `${x}px`; el.style.top = `${y}px`;
    this.pad.append(el); setTimeout(() => el.remove(), 380);
  }

  local(e) { const r = this.pad.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

  bindPad() {
    const pad = this.pad;
    pad.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      pad.setPointerCapture?.(e.pointerId);
      const p = this.local(e);
      const t = { id: e.pointerId, x0: p.x, y0: p.y, x: p.x, y: p.y, t0: performance.now(), mode: 'pending' };
      this.pointers.set(e.pointerId, t);
      if (this.pointers.size === 1) {
        this.primary = t;
        t.holdTimer = setTimeout(() => {
          if (t.mode === 'pending' && this.primary === t) {
            t.mode = 'hold';
            const a = this.profile.hold;
            if (a && a !== 'none') { this.held.add(a); this.buzz(); this.flash(t.x, t.y, a === 'START' ? '▶' : a, 'a'); }
          }
        }, HOLD_MS);
      } else if (this.pointers.size === 2) {
        // Two fingers: the C-stick (or D-pad) from their midpoint; the first finger stops steering.
        if (this.primary) { clearTimeout(this.primary.holdTimer); this.primary.mode = 'two'; }
        this.endStick();
        const [a, b] = [...this.pointers.values()];
        this.two = { cx0: (a.x + b.x) / 2, cy0: (a.y + b.y) / 2 };
        if (this.profile.twoFinger === 'cstick') { this.cring.style.left = `${this.two.cx0}px`; this.cring.style.top = `${this.two.cy0}px`; this.cring.classList.add('on'); }
      }
    });
    pad.addEventListener('pointermove', (e) => {
      const t = this.pointers.get(e.pointerId); if (!t) return;
      const p = this.local(e); t.x = p.x; t.y = p.y;
      if (this.two && this.pointers.size >= 2) return this.moveTwo();
      if (t !== this.primary || t.mode === 'two') return;
      const dx = t.x - t.x0, dy = t.y - t.y0;
      if ((t.mode === 'pending' || t.mode === 'hold') && Math.hypot(dx, dy) > MOVE_SLOP) {
        if (t.mode === 'pending') { clearTimeout(t.holdTimer); t.mode = 'stick'; } else t.mode = 'hold+stick';
        this.ring.style.left = `${t.x0}px`; this.ring.style.top = `${t.y0}px`; this.ring.classList.add('on');
      }
      if (t.mode === 'stick' || t.mode === 'hold+stick') {
        const d = Math.hypot(dx, dy), k = d > this.radius ? this.radius / d : 1;
        this.stick = { x: (dx * k) / this.radius, y: (dy * k) / this.radius };
        const thumb = this.ring.firstElementChild;
        thumb.style.transform = `translate(${dx * k}px, ${dy * k}px)`;
      }
    });
    const end = (e) => {
      const t = this.pointers.get(e.pointerId); if (!t) return;
      this.pointers.delete(e.pointerId);
      clearTimeout(t.holdTimer);
      if (this.two && this.pointers.size < 2) this.endTwo();
      if (t !== this.primary) return;
      const dt = performance.now() - t.t0, dx = t.x - t.x0, dy = t.y - t.y0, dist = Math.hypot(dx, dy);
      if (t.mode === 'pending' && dt < HOLD_MS) {
        this.pulse(this.profile.tap); if (this.profile.tap !== 'none') this.flash(t.x, t.y, this.profile.tap, 'a');
      } else if ((t.mode === 'stick') && dt < SWIPE_MS && dist > SWIPE_MIN) {
        const vertical = Math.abs(dy) > Math.abs(dx) * 1.3;
        let a = this.profile.swipe;
        if (vertical && dy < 0 && this.profile.swipeUp !== 'same') a = this.profile.swipeUp;
        if (vertical && dy > 0 && this.profile.swipeDown !== 'same') a = this.profile.swipeDown;
        this.stick = { x: 0, y: 0 }; // a swipe is a button, not a nudge of the stick
        this.pulse(a); if (a !== 'none') this.flash(t.x, t.y, a, 'b');
      }
      if (t.mode.startsWith('hold')) this.held.delete(this.profile.hold);
      this.primary = null;
      this.endStick();
    };
    pad.addEventListener('pointerup', end);
    pad.addEventListener('pointercancel', end);
    pad.addEventListener('lostpointercapture', end);
  }

  moveTwo() {
    const [a, b] = [...this.pointers.values()];
    const dx = (a.x + b.x) / 2 - this.two.cx0, dy = (a.y + b.y) / 2 - this.two.cy0;
    const r = this.radius * 0.8, d = Math.hypot(dx, dy), k = d > r ? r / d : 1;
    if (this.profile.twoFinger === 'cstick') {
      this.cstick = { x: (dx * k) / r, y: (dy * k) / r };
      this.cring.firstElementChild.style.transform = `translate(${dx * k}px, ${dy * k}px)`;
    } else if (this.profile.twoFinger === 'dpad') {
      this.dpad.clear();
      if (d > 18) {
        if (Math.abs(dx) > Math.abs(dy)) this.dpad.add(dx < 0 ? 'D_LEFT' : 'D_RIGHT'); else this.dpad.add(dy < 0 ? 'D_UP' : 'D_DOWN');
      }
    }
  }
  endTwo() {
    this.two = null; this.cstick = { x: 0, y: 0 }; this.dpad.clear();
    this.cring.classList.remove('on'); this.cring.firstElementChild.style.transform = '';
  }
  endStick() {
    this.stick = { x: 0, y: 0 };
    this.ring.classList.remove('on'); this.ring.firstElementChild.style.transform = '';
  }

  bindKey(el) {
    const btn = el.dataset.btn;
    const down = (e) => { e.preventDefault(); el.setPointerCapture?.(e.pointerId); this.keysDown.add(btn); el.classList.add('on'); this.buzz(); };
    const up = () => { this.keysDown.delete(btn); el.classList.remove('on'); };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('lostpointercapture', up);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  /** The current touch state: a set of pressed button names plus analog sticks as GameCube bytes. */
  read() {
    const now = performance.now();
    const pressed = new Set([...this.keysDown, ...this.held, ...this.dpad]);
    for (const [a, until] of this.pulses) { if (until > now) pressed.add(a); else this.pulses.delete(a); }
    const byte = (v, invert) => Math.max(0, Math.min(255, Math.round(0x80 + (invert ? -v : v) * 0x60)));
    return {
      pressed,
      analog: { stickX: byte(this.stick.x), stickY: byte(this.stick.y, true), cStickX: byte(this.cstick.x), cStickY: byte(this.cstick.y, true) },
      active: this.pointers.size > 0 || pressed.size > 0,
    };
  }

  releaseAll() {
    this.keysDown.clear(); this.held.clear(); this.pulses.clear(); this.dpad.clear();
    this.pointers.clear(); this.primary = null; this.endStick(); this.endTwo();
    for (const k of document.querySelectorAll('.key.on')) k.classList.remove('on');
  }
}
