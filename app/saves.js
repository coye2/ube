/* Saves lie in localStorage as Flash's own .sol files. The newer Flash code here (new player, restart island, import) writes them in format 3, whose whole numbers
   the older game code reads as nothing in Ruffle. So every format 3 save is turned into format 0 as it is written: same content, which both can read. */
const PopSaves = (() => {
  const text = new TextDecoder(), enc = new TextEncoder();
  function read3(b, from, end) {
    let p = from, strs = [], objs = [], traits = []; const v = new DataView(b.buffer, b.byteOffset);
    const u29 = () => { let n = 0; for (let k = 0; k < 4; k++) { const x = b[p++]; if (k === 3) return n << 8 | x; n = n << 7 | x & 127; if (!(x & 128)) return n; } }, dbl = () => { const x = v.getFloat64(p); p += 8; return x; };
    const str = () => { const n = u29(); if (!(n & 1)) return strs[n >> 1]; const s = text.decode(b.subarray(p, p + (n >> 1))); p += n >> 1; if (s) strs.push(s); return s; };
    const val = () => {
      const t = b[p++]; if (t === 0) return undefined; if (t === 1) return null; if (t === 2) return false; if (t === 3) return true; if (t === 4) { const n = u29(); return n & 0x10000000 ? n - 0x20000000 : n; } if (t === 5) return dbl(); if (t === 6) return str();
      if (t === 8) { const n = u29(); if (!(n & 1)) return objs[n >> 1]; const d = new Date(dbl()); objs.push(d); return d; }
      if (t === 9) { const n = u29(); if (!(n & 1)) return objs[n >> 1]; const a = []; objs.push(a); for (let k; (k = str());) a[k] = val(); for (let i = 0; i < n >> 1; i++) a[i] = val(); return a; }
      if (t === 10) { const n = u29(); if (!(n & 1)) return objs[n >> 1]; let tr; if (!(n & 2)) tr = traits[n >> 2]; else { if (n & 4) throw Error('special object'); tr = { dyn: n & 8, names: [] }; str(); for (let i = 0; i < n >> 4; i++) tr.names.push(str()); traits.push(tr); } const o = {}; objs.push(o); for (const k of tr.names) o[k] = val(); if (tr.dyn) for (let k; (k = str());) o[k] = val(); return o; }
      throw Error('kind ' + t);
    };
    const out = []; while (p < end) { const k = str(); out.push([k, val()]); if (b[p++] !== 0) throw Error('place ' + p); } return out;
  }
  function write0(list) {
    const o = [], u16 = (n) => o.push(n >> 8 & 255, n & 255), u32 = (n) => { u16(n >>> 16); u16(n); }, str = (s) => { const e = enc.encode(s); u16(e.length); o.push(...e); }, dbl = (x) => { const d = new DataView(new ArrayBuffer(8)); d.setFloat64(0, x); for (let i = 0; i < 8; i++) o.push(d.getUint8(i)); };
    const val = (x) => {
      if (x === undefined) return o.push(6); if (x === null) return o.push(5); if (typeof x === 'number') { o.push(0); return dbl(x); } if (typeof x === 'boolean') return o.push(1, +x); if (typeof x === 'string') { const e = enc.encode(x); if (e.length < 65536) { o.push(2); return str(x); } o.push(12); u32(e.length); for (const c of e) o.push(c); return; }
      if (x instanceof Date) { o.push(11); dbl(+x); return u16(0); } if (Array.isArray(x)) { o.push(8); u32(x.length); } else o.push(3); for (const k of Object.keys(x)) { str(k); val(x[k]); } u16(0); o.push(9);
    }; for (const [k, x] of list) { str(k); val(x); o.push(0); } return o;
  }
  const bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)), base = (a) => { let s = ''; for (const c of a) s += String.fromCharCode(c); return btoa(s); };
  function convert(s) {
    const b = bytes(s); if (b[0] !== 0 || b[1] !== 0xbf || text.decode(b.subarray(6, 10)) !== 'TCSO') return s; const at = 18 + (b[16] << 8 | b[17]) + 4; if (b[at - 1] !== 3) return s;
    const body = write0(read3(b, at, b.length)), head = [...b.subarray(0, at)], n = head.length + body.length - 6; head[at - 1] = 0; for (let i = 0; i < 4; i++) head[2 + i] = n >>> (24 - 8 * i) & 255; return base(head.concat(body));
  }
  return { convert, returning: false, guard: false };
})();
if (typeof window !== 'undefined') {                                         /* Ruffle writes with localStorage[name] = ..., the pages with setItem: both come through here */
  const real = window.localStorage, put = (k, s) => { if (PopSaves.guard && /\/\/Char$/.test(k)) return; if (PopSaves.returning && /\/\/Char$/.test(k) && !atob(PopSaves.convert(String(s))).includes('flashpointReady')) return; if (/\/\//.test(k)) try { s = PopSaves.convert(String(s)); } catch (e) { console.error('save ' + k + ' kept as it is: ' + e.message + ' ' + String(s).slice(0, 600)); } real.setItem(k, s); };
  const drop = (k) => { if (!(PopSaves.guard && /\/\/Char$/.test(k))) real.removeItem(k); };
  const face = new Proxy(real, { get: (t, k) => k === 'setItem' ? put : k === 'removeItem' ? drop : typeof t[k] === 'function' ? t[k].bind(t) : t[k], set: (t, k, s) => { put(k, s); return true; }, deleteProperty: (t, k) => { drop(k); return true; } }); Object.defineProperty(window, 'localStorage', { configurable: true, get: () => face });
  /* the title screen empties the save and makes up a character for show: not with a real one, until "new player" is chosen */
  PopSaves.player = () => Object.keys(real).some((n) => /\/\/Char$/.test(n) && atob(real.getItem(n)).includes('flashpointReady')); PopSaves.guard = /^(Home)?$/.test(new URLSearchParams(location.search).get('room') || '') && PopSaves.player();
}
