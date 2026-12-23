// Software GX renderer: replays a GameCube graphics command stream (FIFO bytes) against a CP/BP/XF register
// state and main RAM, and rasterizes it into a 640x528 EFB. Used offline to build and check rendering from
// captured frames; the same decoding feeds the WebGPU renderer later.
// Covers: vertex loading (direct + indexed), position/texture matrices, perspective/ortho projection,
// viewport, scissor, culling, vertex/material colours, texture decode (I4 I8 IA4 IA8 565 5A3 RGBA8 C4 C8 C14 CMPR),
// TLUT loads, multi-stage TEV with konst colours, alpha test, z buffer, blending, EFB copies to XFB.
// Not yet: lighting, fog, indirect textures, EFB copies to textures, mipmaps, bump.

const f32 = new Float32Array(1), u32v = new Uint32Array(f32.buffer);
const asF = (u) => { u32v[0] = u; return f32[0]; };
const COMP = [1, 1, 2, 2, 4, 0, 0, 0];
const COLOR = [2, 3, 4, 2, 3, 4, 0, 0];
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

export class GXRaster {
  constructor(ram, state = null, { scale = 1 } = {}) {
    this.s = scale;
    this.ram = ram;                                       // Uint8Array of main RAM (phys 0..)
    this.cp = new Uint32Array(256); this.bp = new Uint32Array(256); this.xf = new Uint32Array(0x1100);
    if (state) { const s = new Uint32Array(state.buffer, state.byteOffset, state.length >> 2); this.cp.set(s.subarray(0, 256)); this.bp.set(s.subarray(256, 512)); this.xf.set(s.subarray(512, 512 + 0x1100)); }
    this.W = Math.round(640 * scale); this.H = Math.round(528 * scale);
    this.color = new Uint8Array(this.W * this.H * 4); this.depth = new Float32Array(this.W * this.H).fill(1);
    this.tmem = new Uint8Array(0x100000);
    this.frames = []; this.log = []; this.stats = { draws: 0, tris: 0, pixels: 0, copies: 0, unknown: 0 };
    this.texCache = new Map();
    this.efbTex = new Map();   // EFB copies to textures, kept as images (by RAM address) instead of re-encoding
    this.tregs = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]]; this.kregs = [[255, 255, 255, 255], [255, 255, 255, 255], [255, 255, 255, 255], [255, 255, 255, 255]];
    for (let k = 0xe0; k < 0xe8; k++) this.tevRegWrite(k, this.bp[k]);
  }
  // Start a new frame from a register snapshot; the EFB and the texture cache carry over (as on hardware)
  reset(state) {
    const s = new Uint32Array(state.buffer, state.byteOffset, state.length >> 2);
    this.cp.set(s.subarray(0, 256)); this.bp.set(s.subarray(256, 512)); this.xf.set(s.subarray(512, 512 + 0x1100));
    for (let k = 0xe0; k < 0xe8; k++) this.tevRegWrite(k, this.bp[k]);
    this.frames = []; this.log = []; this.stats = { draws: 0, tris: 0, pixels: 0, copies: 0, unknown: 0 };
    if (this.texCache.size > 512) this.texCache.clear();
  }
  // TEV colour / konst registers share addresses 0xE0-0xE7 (bit 23 selects konst); keep both copies
  tevRegWrite(reg, v) {
    const k = (reg - 0xe0) >> 1, hiHalf = (reg - 0xe0) & 1, isK = (v >>> 23) & 1, s11 = (x) => (x << 21) >> 21;
    const x = v & 0x7ff, y = (v >>> 12) & 0x7ff, dst = isK ? this.kregs[k] : this.tregs[k], cv = isK ? (q) => q & 255 : s11;
    if (!hiHalf) { dst[0] = cv(x); dst[3] = cv(y); } else { dst[2] = cv(x); dst[1] = cv(y); }
  }
  r8(a) { return this.ram[a & 0x1ffffff]; }
  r16(a) { a &= 0x1ffffff; return (this.ram[a] << 8) | this.ram[a + 1]; }
  r32(a) { a &= 0x1ffffff; return ((this.ram[a] << 24) | (this.ram[a + 1] << 16) | (this.ram[a + 2] << 8) | this.ram[a + 3]) >>> 0; }

  // ---------- command stream ----------
  run(bytes, depth = 0) {
    const b = bytes, n = b.length, u32 = (k) => ((b[k] << 24) | (b[k + 1] << 16) | (b[k + 2] << 8) | b[k + 3]) >>> 0;
    let i = 0;
    while (i < n) {
      const op = b[i];
      if (op === 0x00 || op === 0x44 || op === 0x48) { i++; continue; }
      if (op === 0x08) { if (i + 6 > n) break; this.cp[b[i + 1]] = u32(i + 2); if (b[i + 1] === 0x30) this.xf[0x1018] = u32(i + 2); if (b[i + 1] === 0x40) this.xf[0x1019] = u32(i + 2); i += 6; continue; }
      if (op === 0x10) {
        if (i + 5 > n) break; const w = u32(i + 1), cnt = (w >>> 16) + 1, a = w & 0xffff;
        for (let k = 0; k < cnt; k++) if (a + k < 0x1100) this.xf[a + k] = u32(i + 5 + 4 * k);
        this.xfDirty = true;
        i += 5 + 4 * cnt; continue;
      }
      if (op === 0x20 || op === 0x28 || op === 0x30 || op === 0x38) { // indexed XF load from array 12..15
        const w = u32(i + 1), idx = w >>> 16, len = ((w >>> 12) & 15) + 1, addr = w & 0xfff, arr = 0xc + ((op - 0x20) >> 3);
        const base = this.cp[0xa0 + arr] & 0x1ffffff, stride = this.cp[0xb0 + arr];
        for (let k = 0; k < len; k++) this.xf[addr + k] = this.r32(base + idx * stride + 4 * k);
        this.xfDirty = true;
        i += 5; continue;
      }
      if (op === 0x40) { const a = u32(i + 1), s = u32(i + 5); i += 9; if (depth < 4 && s < 0x400000) this.run(this.ram.subarray(a & 0x1ffffff, (a & 0x1ffffff) + s), depth + 1); continue; }
      if (op === 0x61) { this.bpWrite(b[i + 1], u32(i + 1) & 0xffffff); i += 5; continue; }
      if (op >= 0x80 && op < 0xc0) {
        const count = (b[i + 1] << 8) | b[i + 2], fmt = op & 7, layout = this.layout(fmt), vs = layout.size;
        const start = i + 3; i = start + count * vs;
        if (i > n) break;
        this.draw(op & 0xf8, fmt, layout, b, start, count);
        continue;
      }
      this.stats.unknown++; i++;
    }
  }
  bpWrite(reg, v) {
    this.stateVer = (this.stateVer | 0) + 1;
    if (reg === 0xfe) { this.bpMask = v; return; }
    const m = this.bpMask ?? 0xffffff; this.bpMask = undefined;
    this.bp[reg] = (this.bp[reg] & ~m) | (v & m);
    v = this.bp[reg];
    if (reg >= 0xe0 && reg < 0xe8) this.tevRegWrite(reg, v);
    if (reg === 0x52) this.efbCopy(v);
    else if (reg === 0x65) this.loadTlut(v);
    else if (reg === 0x64) { /* tlut src address */ }
  }
  loadTlut(v) {
    const src = (this.bp[0x64] & 0x1fffff) << 5, tmemOff = (v & 0x3ff) << 9, count = ((v >>> 10) & 0x7ff) * 16 * 2;
    for (let k = 0; k < count; k++) this.tmem[(tmemOff + k) & 0xfffff] = this.r8(src + k);
    this.texCache.clear();
  }

  // ---------- vertex format ----------
  layout(fmt) {
    const lo = this.cp[0x50], hi = this.cp[0x60], A = this.cp[0x70 + fmt], B = this.cp[0x80 + fmt], C = this.cp[0x90 + fmt];
    const lkey = `${lo},${hi},${A},${B},${C}`, cached = (this.layoutCache ??= new Map()).get(lkey);
    if (cached) return cached;
    const L0 = this.layoutUncached(lo, hi, A, B, C);
    this.layoutCache.set(lkey, L0);
    return L0;
  }
  layoutUncached(lo, hi, A, B, C) {
    const L = { attrs: [], size: 0 };
    const add = (kind, desc, extra) => {
      if (!desc) return;
      let sz;
      if (desc === 1) sz = extra.direct; else sz = desc === 2 ? 1 : 2;
      L.attrs.push({ kind, desc, off: L.size, ...extra }); L.size += sz;
    };
    add('pnmtx', lo & 1, { direct: 1 });
    for (let t = 0; t < 8; t++) add('texmtx' + t, (lo >>> (1 + t)) & 1, { direct: 1, t });
    const posCnt = A & 1, posFmt = (A >>> 1) & 7, posSh = (A >>> 4) & 31;
    add('pos', (lo >>> 9) & 3, { direct: (posCnt ? 3 : 2) * COMP[posFmt], cnt: posCnt ? 3 : 2, fmt: posFmt, sh: posSh, arr: 0 });
    const nrmDesc = (lo >>> 11) & 3, nbt = (A >>> 9) & 1, nrmFmt = (A >>> 10) & 7, n3 = (A >>> 31) & 1;
    if (nrmDesc) {
      const one = nrmDesc === 2 ? 1 : 2, ni = nbt && n3 ? 3 : 1;
      L.attrs.push({ kind: 'nrm', desc: nrmDesc, off: L.size, fmt: nrmFmt, cnt: nbt ? 9 : 3, arr: 1 });
      L.size += nrmDesc === 1 ? (nbt ? 9 : 3) * COMP[nrmFmt] : one * ni;
    }
    add('col0', (lo >>> 13) & 3, { direct: COLOR[(A >>> 14) & 7], fmt: (A >>> 14) & 7, arr: 2 });
    add('col1', (lo >>> 15) & 3, { direct: COLOR[(A >>> 18) & 7], fmt: (A >>> 18) & 7, arr: 3 });
    const tex = [[(A >>> 21) & 1, (A >>> 22) & 7, (A >>> 25) & 31], [B & 1, (B >>> 1) & 7, (B >>> 4) & 31], [(B >>> 9) & 1, (B >>> 10) & 7, (B >>> 13) & 31],
      [(B >>> 18) & 1, (B >>> 19) & 7, (B >>> 22) & 31], [(B >>> 27) & 1, (B >>> 28) & 7, C & 31], [(C >>> 5) & 1, (C >>> 6) & 7, (C >>> 9) & 31],
      [(C >>> 14) & 1, (C >>> 15) & 7, (C >>> 18) & 31], [(C >>> 23) & 1, (C >>> 24) & 7, (C >>> 27) & 31]];
    for (let t = 0; t < 8; t++) add('tex' + t, (hi >>> (2 * t)) & 3, { direct: (tex[t][0] ? 2 : 1) * COMP[tex[t][1]], cnt: tex[t][0] ? 2 : 1, fmt: tex[t][1], sh: tex[t][2], arr: 4 + t, t });
    L.byteDequant = (A >>> 30) & 1;
    return L;
  }
  readComp(src, off, fmt, sh) {
    const s = 2 ** -sh;
    switch (fmt) {
      case 0: return src(off) * s;
      case 1: return ((src(off) << 24) >> 24) * s;
      case 2: return ((src(off) << 8) | src(off + 1)) * s;
      case 3: return ((((src(off) << 8) | src(off + 1)) << 16) >> 16) * s;
      default: return asF(((src(off) << 24) | (src(off + 1) << 16) | (src(off + 2) << 8) | src(off + 3)) >>> 0);
    }
  }
  readColor(src, off, fmt) {
    const b0 = src(off), b1 = src(off + 1);
    switch (fmt) {
      case 0: { const v = (b0 << 8) | b1; return [((v >> 11) & 31) * 255 / 31, ((v >> 5) & 63) * 255 / 63, (v & 31) * 255 / 31, 255]; }
      case 1: case 2: return [b0, b1, src(off + 2), 255];
      case 3: return [(b0 >> 4) * 17, (b0 & 15) * 17, (b1 >> 4) * 17, (b1 & 15) * 17];
      case 4: { const v = (b0 << 16) | (b1 << 8) | src(off + 2); return [((v >> 18) & 63) * 255 / 63, ((v >> 12) & 63) * 255 / 63, ((v >> 6) & 63) * 255 / 63, (v & 63) * 255 / 63]; }
      default: return [b0, b1, src(off + 2), src(off + 3)];
    }
  }
  loadVertex(L, b, at) {
    const v = { pnmtx: this.cp[0x30] & 63, texmtx: [], tex: [], col: [null, null], pos: [0, 0, 0] };
    const cpA = this.cp[0x30], cpB = this.cp[0x40];
    for (let t = 0; t < 8; t++) v.texmtx[t] = t < 4 ? (cpA >>> (6 + 6 * t)) & 63 : (cpB >>> (6 * (t - 4))) & 63;
    for (const a of L.attrs) {
      let src = (k) => b[at + k], off = a.off;
      if (a.desc >= 2 && a.arr !== undefined) {
        const idx = a.desc === 2 ? b[at + a.off] : (b[at + a.off] << 8) | b[at + a.off + 1];
        const base = (this.cp[0xa0 + a.arr] & 0x1ffffff) + idx * (this.cp[0xb0 + a.arr] & 0xff);
        src = (k) => this.ram[(base + k) & 0x1ffffff]; off = 0;
      }
      if (a.kind === 'pnmtx') v.pnmtx = b[at + a.off] & 63;
      else if (a.kind.startsWith('texmtx')) v.texmtx[a.t] = b[at + a.off] & 63;
      else if (a.kind === 'pos') { const sz = COMP[a.fmt]; for (let k = 0; k < a.cnt; k++) v.pos[k] = this.readComp(src, off + k * sz, a.fmt, a.sh); }
      else if (a.kind === 'nrm') { const sz = COMP[a.fmt], sh = a.fmt === 1 ? 6 : a.fmt === 3 ? 14 : 0; v.nrm = [0, 1, 2].map((k) => this.readComp(src, off + k * sz, a.fmt, sh)); }
      else if (a.kind === 'col0') v.col[0] = this.readColor(src, off, a.fmt);
      else if (a.kind === 'col1') v.col[1] = this.readColor(src, off, a.fmt);
      else if (a.kind.startsWith('tex')) { const sz = COMP[a.fmt]; v.tex[a.t] = [this.readComp(src, off, a.fmt, a.sh), a.cnt > 1 ? this.readComp(src, off + sz, a.fmt, a.sh) : 0]; }
    }
    return v;
  }

  // ---------- transform ----------
  mtx(row) { const x = this.xf; return (k) => asF(x[row * 4 + k]); }
  // Per-draw constants (projection, viewport, texgens, channels, lights), so the per-vertex work stays small
  xfCtx() {
    const x = this.xf, F = (a) => asF(x[a]);
    const c = { P: [F(0x1020), F(0x1021), F(0x1022), F(0x1023), F(0x1024), F(0x1025)], ortho: x[0x1026] & 1,
      vp: [F(0x101a), F(0x101b), F(0x101c), F(0x101d), F(0x101e), F(0x101f)], nt: x[0x103f] & 15, tg: [], ch: [], lights: [], S: this.s };
    for (let t = 0; t < c.nt; t++) { const info = x[0x1040 + t], post = x[0x1050 + t]; c.tg.push({ proj: (info >>> 1) & 1, src: (info >>> 7) & 31, type: (info >>> 4) & 7, post: (x[0x1012] & 1) ? post & 63 : -1, norm: (post >>> 8) & 1 }); }
    let needLights = false;
    for (let k = 0; k < 2; k++) {
      const ctl = x[0x100e + k], actl = x[0x1010 + k], mat = x[0x100c + k], amb = x[0x100a + k];
      const ch = { ctl, actl, mat: [mat >>> 24, (mat >>> 16) & 255, (mat >>> 8) & 255, mat & 255], amb: [amb >>> 24, (amb >>> 16) & 255, (amb >>> 8) & 255, amb & 255],
        mask: ((ctl >>> 2) & 15) | (((ctl >>> 11) & 15) << 4), amask: ((actl >>> 2) & 15) | (((actl >>> 11) & 15) << 4) };
      if ((ctl & 2) || (actl & 2)) needLights = true;
      c.ch.push(ch);
    }
    if (needLights) for (let i = 0; i < 8; i++) {
      const b = 0x600 + i * 16, col = x[b + 3];
      c.lights.push({ col: [col >>> 24, (col >>> 16) & 255, (col >>> 8) & 255, col & 255], a: [F(b + 4), F(b + 5), F(b + 6)], k: [F(b + 7), F(b + 8), F(b + 9)],
        pos: [F(b + 10), F(b + 11), F(b + 12)], dir: [F(b + 13), F(b + 14), F(b + 15)] });
    }
    return c;
  }
  transform(v) {
    const X = this.X ?? (this.X = this.xfCtx()), x = this.xf, p = v.pos, r = v.pnmtx * 4;
    const ex = asF(x[r]) * p[0] + asF(x[r + 1]) * p[1] + asF(x[r + 2]) * p[2] + asF(x[r + 3]);
    const ey = asF(x[r + 4]) * p[0] + asF(x[r + 5]) * p[1] + asF(x[r + 6]) * p[2] + asF(x[r + 7]);
    const ez = asF(x[r + 8]) * p[0] + asF(x[r + 9]) * p[1] + asF(x[r + 10]) * p[2] + asF(x[r + 11]);
    const P = X.P;
    let cx, cy, cz, cw;
    if (!X.ortho) { cx = P[0] * ex + P[1] * ez; cy = P[2] * ey + P[3] * ez; cz = P[4] * ez + P[5]; cw = -ez; }
    else { cx = P[0] * ex + P[1]; cy = P[2] * ey + P[3]; cz = P[4] * ez + P[5]; cw = 1; }
    const tc = [];
    for (let t = 0; t < X.nt; t++) {
      const g = X.tg[t];
      let s0 = 0, s1 = 0, s2 = 1;
      if (g.src === 0) { s0 = p[0]; s1 = p[1]; s2 = p[2]; }
      else if (g.src >= 5 && g.src <= 12) { const q = v.tex[g.src - 5]; if (q) { s0 = q[0]; s1 = q[1]; } }
      else if (g.src === 1 && v.nrm) { s0 = v.nrm[0]; s1 = v.nrm[1]; s2 = v.nrm[2]; }
      else if (g.src === 2 || g.src === 3) { const cc = v.col[g.src - 2]; if (cc) { s0 = cc[0] / 255; s1 = cc[1] / 255; } }
      if (g.type !== 0) { tc.push([s0, s1, 1]); continue; }
      const m = v.texmtx[t] * 4;
      let u = asF(x[m]) * s0 + asF(x[m + 1]) * s1 + asF(x[m + 2]) * s2 + asF(x[m + 3]);
      let w = asF(x[m + 4]) * s0 + asF(x[m + 5]) * s1 + asF(x[m + 6]) * s2 + asF(x[m + 7]), q = 1;
      if (g.proj) q = asF(x[m + 8]) * s0 + asF(x[m + 9]) * s1 + asF(x[m + 10]) * s2 + asF(x[m + 11]);
      if (g.post >= 0) {
        const pm = 0x500 + g.post * 4;
        let a = u, b = w, cq = q; if (g.norm) { const l = Math.hypot(a, b, cq) || 1; a /= l; b /= l; cq /= l; }
        u = asF(x[pm]) * a + asF(x[pm + 1]) * b + asF(x[pm + 2]) * cq + asF(x[pm + 3]);
        w = asF(x[pm + 4]) * a + asF(x[pm + 5]) * b + asF(x[pm + 6]) * cq + asF(x[pm + 7]);
        q = asF(x[pm + 8]) * a + asF(x[pm + 9]) * b + asF(x[pm + 10]) * cq + asF(x[pm + 11]);
      }
      tc.push([u, w, q || 1]);
    }
    // lighting needs the view-space normal (normal matrix 0x400 + 3 rows per position matrix)
    let n = null;
    if (X.lights.length && v.nrm) {
      const nr = 0x400 + (v.pnmtx % 32) * 3, nn = v.nrm;
      const nx = asF(x[nr]) * nn[0] + asF(x[nr + 1]) * nn[1] + asF(x[nr + 2]) * nn[2];
      const ny = asF(x[nr + 3]) * nn[0] + asF(x[nr + 4]) * nn[1] + asF(x[nr + 5]) * nn[2];
      const nz = asF(x[nr + 6]) * nn[0] + asF(x[nr + 7]) * nn[1] + asF(x[nr + 8]) * nn[2];
      const l = Math.hypot(nx, ny, nz) || 1; n = [nx / l, ny / l, nz / l];
    }
    const light = (ch, mask, comp4) => {   // GX lighting: ambient + sum over enabled lights of colour * attenuation * diffuse
      const ctl = comp4 ? ch.actl : ch.ctl, amb = (ctl & 0x40) ? (v.col[comp4 ? 0 : 0] ?? [255, 255, 255, 255]) : ch.amb;
      const acc = comp4 ? [0, 0, 0, amb[3]] : [amb[0], amb[1], amb[2], 0];
      const dfn = (ctl >>> 7) & 3, attn = (ctl >>> 9) & 3;
      for (let i = 0; i < 8; i++) {
        if (!(mask & (1 << i))) continue;
        const L = X.lights[i]; if (!L) continue;
        let lx = L.pos[0] - ex, ly = L.pos[1] - ey, lz = L.pos[2] - ez;
        const d2 = lx * lx + ly * ly + lz * lz, d = Math.sqrt(d2) || 1; lx /= d; ly /= d; lz /= d;
        let dif = 1;
        if (dfn && n) { dif = n[0] * lx + n[1] * ly + n[2] * lz; if (dfn === 2) dif = Math.max(0, dif); }
        else if (dfn && !n) dif = 1;
        let at = 1;
        if (attn === 3) {          // spot: angular * distance attenuation
          const cs = Math.max(0, -(lx * L.dir[0] + ly * L.dir[1] + lz * L.dir[2]));
          const ang = Math.max(0, L.a[0] + L.a[1] * cs + L.a[2] * cs * cs), den = L.k[0] + L.k[1] * d + L.k[2] * d2;
          at = den > 0 ? ang / den : ang;
        } else if (attn === 1 && n) { // specular (approximation)
          const h = Math.max(0, n[0] * L.dir[0] + n[1] * L.dir[1] + n[2] * L.dir[2]);
          const ang = Math.max(0, L.a[0] + L.a[1] * h + L.a[2] * h * h), den = L.k[0] + L.k[1] * h + L.k[2] * h * h;
          at = den > 0 ? ang / den : ang; dif = dfn ? Math.max(0, n[0] * L.pos[0] + n[1] * L.pos[1] + n[2] * L.pos[2]) > 0 ? 1 : 0 : 1;
        }
        const f = dif * at;
        if (comp4) acc[3] += L.col[3] * f; else { acc[0] += L.col[0] * f; acc[1] += L.col[1] * f; acc[2] += L.col[2] * f; }
      }
      return acc.map((q) => clamp(q, 0, 255) / 255);
    };
    const chan = (k) => {
      const ch = X.ch[k], vc = v.col[k] ?? (k === 1 ? v.col[0] : null) ?? [255, 255, 255, 255];
      const mat = (ch.ctl & 1) ? vc : ch.mat, amat = (ch.actl & 1) ? vc[3] : ch.mat[3];
      let r0 = mat[0], g0 = mat[1], b0 = mat[2], a0 = amat;
      if (ch.ctl & 2) { const l = light(ch, ch.mask, false); r0 *= l[0]; g0 *= l[1]; b0 *= l[2]; }
      if (ch.actl & 2) { const l = light(ch, ch.amask, true); a0 *= l[3]; }
      return [r0, g0, b0, a0];
    };
    return { cx, cy, cz, cw, tc, c0: chan(0), c1: chan(1) };
  }
  toScreen(t) {
    const X = this.X ?? (this.X = this.xfCtx()), vp = X.vp, S = X.S;
    const iw = 1 / t.cw, nx = t.cx * iw, ny = t.cy * iw, nz = t.cz * iw;
    return { x: (vp[3] - 342 + nx * vp[0]) * S, y: (vp[4] - 342 + ny * vp[1]) * S, z: (vp[5] + nz * vp[2]) / 16777215, iw, tc: t.tc, c0: t.c0, c1: t.c1 };
  }

  // ---------- primitives ----------
  draw(prim, fmt, L, b, start, count) {
    this.stats.draws++; this.X = this.xfCtx();
    const vs = [];
    for (let k = 0; k < count; k++) { const v = this.loadVertex(L, b, start + k * L.size); vs.push(this.transform(v)); }
    const tris = [];
    if (prim === 0x80 || prim === 0x88) for (let k = 0; k + 3 < count; k += 4) tris.push([k, k + 1, k + 2], [k, k + 2, k + 3]);
    else if (prim === 0x90) for (let k = 0; k + 2 < count; k += 3) tris.push([k, k + 1, k + 2]);
    else if (prim === 0x98) for (let k = 0; k + 2 < count; k++) tris.push(k & 1 ? [k + 1, k, k + 2] : [k, k + 1, k + 2]);
    else if (prim === 0xa0) for (let k = 1; k + 1 < count; k++) tris.push([0, k, k + 1]);
    else return; // lines / points: skipped for now
    this.prepareTev();
    for (const t of tris) { const p = t.map((k) => vs[k]); if (p.some((q) => q.cw <= 1e-6)) continue; this.tri(p.map((q) => this.toScreen(q))); }
  }
  tri([a, b, c]) {
    const area = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
    const cull = (this.bp[0x00] >>> 14) & 3; // 1 = cull front (cw on screen... GX: 1 cull back), 2 = front, 3 all
    if (cull === 3 || area === 0) return;
    if ((cull === 1 && area < 0) || (cull === 2 && area > 0)) return;
    this.stats.tris++;
    const sc0 = this.bp[0x20], sc1 = this.bp[0x21], soff = this.bp[0x59];
    const offx = ((soff & 0x3ff) << 1) - 342, offy = (((soff >>> 10) & 0x3ff) << 1) - 342;
    const S = this.s;
    const sx0 = Math.max(0, Math.floor(((sc0 >>> 12 & 0x7ff) - 342 - offx) * S)), sy0 = Math.max(0, Math.floor(((sc0 & 0x7ff) - 342 - offy) * S));
    const sx1 = Math.min(this.W - 1, Math.ceil(((sc1 >>> 12 & 0x7ff) - 342 - offx + 1) * S) - 1), sy1 = Math.min(this.H - 1, Math.ceil(((sc1 & 0x7ff) - 342 - offy + 1) * S) - 1);
    const minx = Math.max(sx0, Math.floor(Math.min(a.x, b.x, c.x))), maxx = Math.min(sx1, Math.ceil(Math.max(a.x, b.x, c.x)));
    const miny = Math.max(sy0, Math.floor(Math.min(a.y, b.y, c.y))), maxy = Math.min(sy1, Math.ceil(Math.max(a.y, b.y, c.y)));
    if (minx > maxx || miny > maxy) return;
    const inv = 1 / area;
    for (let y = miny; y <= maxy; y++) for (let x = minx; x <= maxx; x++) {
      const px = x + 0.5, py = y + 0.5;
      const w0 = ((b.x - px) * (c.y - py) - (c.x - px) * (b.y - py)) * inv;
      const w1 = ((c.x - px) * (a.y - py) - (a.x - px) * (c.y - py)) * inv;
      const w2 = 1 - w0 - w1;
      if (w0 < 0 || w1 < 0 || w2 < 0) continue;
      this.fragment(x, y, a, b, c, w0, w1, w2);
    }
  }
  fragment(x, y, a, b, c, w0, w1, w2) {
    const z = w0 * a.z + w1 * b.z + w2 * c.z, i = y * this.W + x;
    const zm = this.bp[0x40], zen = zm & 1, zfn = (zm >>> 1) & 7, zup = (zm >>> 4) & 1;
    if (zen) { const d = this.depth[i]; const pass = [false, z < d, z === d, z <= d, z > d, z !== d, z >= d, true][zfn]; if (!pass) return; }
    // perspective-correct interpolation
    const pw = w0 * a.iw + w1 * b.iw + w2 * c.iw, k0 = w0 * a.iw / pw, k1 = w1 * b.iw / pw, k2 = w2 * c.iw / pw;
    const lerp = (fa, fb, fc) => k0 * fa + k1 * fb + k2 * fc;
    const ras = [a.c0, b.c0, c.c0], ras1 = [a.c1, b.c1, c.c1];
    const c0 = [0, 1, 2, 3].map((j) => lerp(ras[0][j], ras[1][j], ras[2][j]));
    const c1 = [0, 1, 2, 3].map((j) => lerp(ras1[0][j], ras1[1][j], ras1[2][j]));
    const uv = (t) => { const ta = a.tc[t], tb = b.tc[t], tcv = c.tc[t]; if (!ta) return [0, 0]; const q = lerp(ta[2], tb[2], tcv[2]) || 1; return [lerp(ta[0], tb[0], tcv[0]) / q, lerp(ta[1], tb[1], tcv[1]) / q]; };
    const out = this.tev(c0, c1, uv);
    if (!out) return;                                           // alpha test failed
    const blend = this.bp[0x41], o = i * 4, dst = this.color;
    if ((blend & 1)) {
      const sf = (blend >>> 8) & 7, df = (blend >>> 5) & 7, sa = out[3] / 255, da = dst[o + 3] / 255;
      const fac = (f, isSrc) => [0, 1, isSrc ? null : null, null, sa, 1 - sa, da, 1 - da][f];
      for (let j = 0; j < 3; j++) {
        const s = out[j], d = dst[o + j];
        const fs = sf === 2 ? d / 255 : sf === 3 ? 1 - d / 255 : fac(sf), fd = df === 2 ? s / 255 : df === 3 ? 1 - s / 255 : fac(df);
        dst[o + j] = clamp(Math.round(s * fs + d * fd), 0, 255);
      }
      if ((blend >>> 4) & 1) dst[o + 3] = out[3];
    } else if ((blend >>> 3) & 1) for (let j = 0; j < 4; j++) dst[o + j] = out[j];
    if (zen && zup) this.depth[i] = z;
    this.stats.pixels++;
  }

  // ---------- TEV ----------
  prepareTev() {
    const bp = this.bp, n = ((bp[0x00] >>> 10) & 15) + 1;
    this.tevStages = [];
    for (let s = 0; s < n; s++) {
      const ord = bp[0x28 + (s >> 1)] >>> ((s & 1) * 12), texmap = ord & 7, texcoord = (ord >>> 3) & 7, texen = (ord >>> 6) & 1, chan = (ord >>> 7) & 7;
      const kselW = bp[0xf6 + (s >> 1)] >>> ((s & 1) * 10), kc = (kselW >>> 4) & 31, ka = (kselW >>> 9) & 31;
      this.tevStages.push({ c: bp[0xc0 + 2 * s], a: bp[0xc1 + 2 * s], texmap, texcoord, texen, chan, kc, ka, tex: texen ? this.texture(texmap) : null });
    }
    // swap tables 0xf6..0xfd low bits: (rb, ga) pairs
    this.swap = [0, 1, 2, 3].map((t) => { const lo = bp[0xf6 + 2 * t], hi = bp[0xf7 + 2 * t]; return [lo & 3, (lo >>> 2) & 3, hi & 3, (hi >>> 2) & 3]; });
  }
  tev(c0, c1, uv) {
    const R = this.tregs.map((x) => (x ?? [0, 0, 0, 0]).slice()), K = this.kregs;
    const konstC = (sel) => sel < 8 ? [[255, 255, 255], [223, 223, 223], [191, 191, 191], [159, 159, 159], [128, 128, 128], [96, 96, 96], [64, 64, 64], [32, 32, 32]][sel]
      : sel >= 12 && sel < 16 ? K[sel - 12].slice(0, 3) : sel >= 16 ? [K[(sel - 16) & 3][(sel - 16) >> 2]].flatMap((v) => [v, v, v]) : [0, 0, 0];
    const konstA = (sel) => sel < 8 ? [255, 223, 191, 159, 128, 96, 64, 32][sel] : sel >= 16 ? K[(sel - 16) & 3][(sel - 16) >> 2] : 0;
    for (const st of this.tevStages) {
      const ras = st.chan === 0 ? c0 : st.chan === 1 ? c1 : st.chan === 7 ? [0, 0, 0, 0] : c0;
      let tx = [255, 255, 255, 255];
      if (st.tex) { const [u, v] = uv(st.texcoord); tx = st.tex.sample(u, v); }
      const ca = st.c, aa = st.a;
      const sw = (col, t) => { const s = this.swap[t]; return [col[s[0]], col[s[1]], col[s[2]], col[s[3]]]; };
      const rasS = sw(ras, aa & 3), texS = sw(tx, (aa >>> 2) & 3);
      const prev = R[0];
      const csel = (k) => [prev.slice(0, 3), [prev[3], prev[3], prev[3]], R[1].slice(0, 3), [R[1][3], R[1][3], R[1][3]], R[2].slice(0, 3), [R[2][3], R[2][3], R[2][3]], R[3].slice(0, 3), [R[3][3], R[3][3], R[3][3]],
        texS.slice(0, 3), [texS[3], texS[3], texS[3]], rasS.slice(0, 3), [rasS[3], rasS[3], rasS[3]], [255, 255, 255], [128, 128, 128], konstC(st.kc), [0, 0, 0]][k];
      const asel = (k) => [prev[3], R[1][3], R[2][3], R[3][3], texS[3], rasS[3], konstA(st.ka), 0][k];
      const op = (a, b, c, d, sub, bias, scale, clampOn, isA) => {
        a &= 255; b &= 255; c &= 255;
        const cc = c + (c >> 7);
        let v = (a * (256 - cc) + b * cc) >> 8;
        v = sub ? d - v : d + v;
        v += [0, 128, -128, 0][bias];
        v = scale === 3 ? v >> 1 : v << [0, 1, 2, 0][scale];
        return clampOn ? clamp(v, 0, 255) : clamp(v, -1024, 1023);
      };
      // colour combiner
      const cA = csel((ca >>> 12) & 15), cB = csel((ca >>> 8) & 15), cC = csel((ca >>> 4) & 15), cD = csel(ca & 15);
      const cbias = (ca >>> 16) & 3, csub = (ca >>> 18) & 1, cclamp = (ca >>> 19) & 1, cscale = (ca >>> 20) & 3, cdest = (ca >>> 22) & 3;
      let cres;
      if (cbias === 3) { // comparison modes
        const mode = ((ca >>> 20) & 3) << 1 | csub, A = cA, B = cB;
        const cmp = (x, y) => (csub ? x === y : x > y);
        const r8 = (v) => v[0], gr = (v) => v[0] | (v[1] << 8), bgr = (v) => v[0] | (v[1] << 8) | (v[2] << 16);
        const pick = [r8, r8, gr, gr, bgr, bgr][mode >> 1 << 1] ?? r8;
        cres = mode >= 6 ? [0, 1, 2].map((j) => cD[j] + (cmp(A[j], B[j]) ? cC[j] : 0)) : cD.map((d, j) => d + (cmp(pick(A), pick(B)) ? cC[j] : 0));
        cres = cres.map((v) => clamp(v, 0, 255));
      } else cres = [0, 1, 2].map((j) => op(cA[j], cB[j], cC[j], cD[j], csub, cbias, cscale, cclamp));
      // alpha combiner
      const aA = asel((aa >>> 13) & 7), aB = asel((aa >>> 10) & 7), aC = asel((aa >>> 7) & 7), aD = asel((aa >>> 4) & 7);
      const abias = (aa >>> 16) & 3, asub = (aa >>> 18) & 1, aclamp = (aa >>> 19) & 1, ascale = (aa >>> 20) & 3, adest = (aa >>> 22) & 3;
      let ares;
      if (abias === 3) ares = clamp(aD + ((asub ? aA === aB : aA > aB) ? aC : 0), 0, 255);
      else ares = op(aA, aB, aC, aD, asub, abias, ascale, aclamp, true);
      R[cdest][0] = cres[0]; R[cdest][1] = cres[1]; R[cdest][2] = cres[2]; R[adest][3] = ares;
    }
    const out = R[0].map((v) => clamp(v, 0, 255));
    // alpha test (BP 0xF3)
    const at = this.bp[0xf3], r0 = at & 255, r1 = (at >>> 8) & 255, f0 = (at >>> 16) & 7, f1 = (at >>> 19) & 7, logic = (at >>> 22) & 3;
    const t = (f, r) => [false, out[3] < r, out[3] === r, out[3] <= r, out[3] > r, out[3] !== r, out[3] >= r, true][f];
    const p0 = t(f0, r0), p1 = t(f1, r1);
    if (![p0 && p1, p0 || p1, p0 !== p1, p0 === p1][logic]) return null;
    return out;
  }

  // ---------- textures ----------
  texture(map) {
    const u = map & 3, hi = map >= 4 ? 0x20 : 0;
    const mode0 = this.bp[0x80 + hi + u], img0 = this.bp[0x88 + hi + u], img3 = this.bp[0x94 + hi + u], tlut = this.bp[0x98 + hi + u];
    const w = (img0 & 0x3ff) + 1, h = ((img0 >>> 10) & 0x3ff) + 1, fmt = (img0 >>> 20) & 15, addr = (img3 & 0xffffff) << 5;
    const ec = this.efbTex.get(addr);
    if (ec) return this.texObj(ec.px, ec.w, ec.h, mode0);
    const key = `${addr}:${w}:${h}:${fmt}:${tlut}:${mode0}`;
    let t = this.texCache.get(key);
    if (!t) { t = this.decodeTexture(addr, w, h, fmt, tlut, mode0); this.texCache.set(key, t); }
    return t;
  }
  decodeTexture(addr, w, h, fmt, tlut, mode0) {
    const px = new Uint8Array(w * h * 4), set = (x, y, r, g, b, a) => { if (x < w && y < h) { const o = (y * w + x) * 4; px[o] = r; px[o + 1] = g; px[o + 2] = b; px[o + 3] = a; } };
    const BW = [8, 8, 8, 4, 4, 4, 4, 0, 8, 8, 4, 0, 0, 0, 8][fmt], BH = [8, 4, 4, 4, 4, 4, 4, 0, 8, 4, 4, 0, 0, 0, 8][fmt];
    const pal = (i) => { const off = ((tlut & 0x3ff) << 9) + i * 2, v = (this.tmem[off & 0xfffff] << 8) | this.tmem[(off + 1) & 0xfffff], pf = (tlut >>> 10) & 3; return this.decode16(v, pf === 0 ? 'ia8' : pf === 1 ? '565' : '5a3'); };
    let p = addr & 0x1ffffff;
    const rd = () => this.ram[(p++) & 0x1ffffff];
    if (!BW) return this.texObj(px, w, h, mode0);
    for (let by = 0; by < h; by += BH) for (let bx = 0; bx < w; bx += BW) {
      if (fmt === 14) { // CMPR: 8x8 block of four 4x4 DXT1 sub-blocks
        for (let sb = 0; sb < 4; sb++) {
          const c0 = (rd() << 8) | rd(), c1 = (rd() << 8) | rd();
          const a = this.decode16(c0, '565'), b = this.decode16(c1, '565');
          const pals = c0 > c1 ? [a, b, a.map((v, j) => (2 * v + b[j]) / 3), a.map((v, j) => (v + 2 * b[j]) / 3)] : [a, b, a.map((v, j) => (v + b[j]) / 2), [0, 0, 0, 0]];
          if (c0 <= c1) pals[3] = [pals[2][0], pals[2][1], pals[2][2], 0];
          for (let y = 0; y < 4; y++) { const bits = rd(); for (let x = 0; x < 4; x++) { const c = pals[(bits >> (6 - 2 * x)) & 3]; set(bx + (sb & 1) * 4 + x, by + (sb >> 1) * 4 + y, c[0], c[1], c[2], c[3] ?? 255); } }
        }
        continue;
      }
      if (fmt === 6) { // RGBA8: AR plane then GB plane
        const ar = [], gb = []; for (let k = 0; k < 32; k++) ar.push(rd()); for (let k = 0; k < 32; k++) gb.push(rd());
        for (let k = 0; k < 16; k++) set(bx + (k & 3), by + (k >> 2), ar[2 * k + 1], gb[2 * k], gb[2 * k + 1], ar[2 * k]);
        continue;
      }
      for (let y = 0; y < BH; y++) for (let x = 0; x < BW;) {
        switch (fmt) {
          case 0: { const v = rd(); for (const n of [v >> 4, v & 15]) { const c = n * 17; set(bx + x, by + y, c, c, c, c); x++; } break; }
          case 1: { const c = rd(); set(bx + x, by + y, c, c, c, c); x++; break; }
          case 2: { const v = rd(), i = (v & 15) * 17, a = (v >> 4) * 17; set(bx + x, by + y, i, i, i, a); x++; break; }
          case 3: { const a = rd(), i = rd(); set(bx + x, by + y, i, i, i, a); x++; break; }
          case 4: { const c = this.decode16((rd() << 8) | rd(), '565'); set(bx + x, by + y, ...c); x++; break; }
          case 5: { const c = this.decode16((rd() << 8) | rd(), '5a3'); set(bx + x, by + y, ...c); x++; break; }
          case 8: { const v = rd(); for (const n of [v >> 4, v & 15]) { set(bx + x, by + y, ...pal(n)); x++; } break; }
          case 9: { set(bx + x, by + y, ...pal(rd())); x++; break; }
          case 10: { set(bx + x, by + y, ...pal(((rd() << 8) | rd()) & 0x3fff)); x++; break; }
          default: x++;
        }
      }
    }
    return this.texObj(px, w, h, mode0);
  }
  decode16(v, f) {
    if (f === '565') return [((v >> 11) & 31) * 255 / 31 | 0, ((v >> 5) & 63) * 255 / 63 | 0, (v & 31) * 255 / 31 | 0, 255];
    if (f === 'ia8') { const i = v & 255; return [i, i, i, v >> 8]; }
    if (v & 0x8000) return [((v >> 10) & 31) * 255 / 31 | 0, ((v >> 5) & 31) * 255 / 31 | 0, (v & 31) * 255 / 31 | 0, 255];
    return [((v >> 8) & 15) * 17, ((v >> 4) & 15) * 17, (v & 15) * 17, ((v >> 12) & 7) * 255 / 7 | 0];
  }
  texObj(px, w, h, mode0) {
    const ws = mode0 & 3, wt = (mode0 >>> 2) & 3;
    const wrap = (c, n, m) => m === 0 ? clamp(c, 0, n - 1) : m === 2 ? (((Math.floor(c / n) & 1) ? n - 1 - ((c % n) + n) % n : ((c % n) + n) % n)) : ((c % n) + n) % n;
    return { w, h, px, sample: (u, v) => { const x = wrap(Math.floor(u * w), w, ws), y = wrap(Math.floor(v * h), h, wt), o = (y * w + x) * 4; return [px[o], px[o + 1], px[o + 2], px[o + 3]]; } };
  }

  // ---------- EFB copy ----------
  efbCopy(v) {
    this.stats.copies++;
    const toXfb = (v >>> 14) & 1, clear = (v >>> 11) & 1;
    const src = this.bp[0x49], size = this.bp[0x4a];
    const S = this.s, x0 = Math.floor((src & 0x3ff) * S), y0 = Math.floor(((src >>> 10) & 0x3ff) * S);
    const w = Math.min(this.W - x0, Math.round(((size & 0x3ff) + 1) * S)), h = Math.min(this.H - y0, Math.round((((size >>> 10) & 0x3ff) + 1) * S));
    if (toXfb) {
      const img = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) img.set(this.color.subarray(((y0 + y) * this.W + x0) * 4, ((y0 + y) * this.W + x0 + w) * 4), y * w * 4);
      for (let k = 3; k < img.length; k += 4) img[k] = 255;
      this.frames.push({ w, h, img });
    } else {
      // copy to a texture: keep the pixels (converted to the copy's format) for texture() to find by address
      const fmt = (v >>> 3) & 15, real = (fmt >> 1) | ((fmt & 1) << 3), inten = (v >>> 15) & 1, dst = (this.bp[0x4b] & 0xffffff) << 5;
      const px = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const o = ((y0 + y) * this.W + x0 + x) * 4, d = (y * w + x) * 4;
        let r = this.color[o], g = this.color[o + 1], b = this.color[o + 2], a = this.color[o + 3];
        const Y = Math.round(0.257 * r + 0.504 * g + 0.098 * b + 16);
        if (inten && real <= 3) { r = g = b = Y; if (real < 2) a = Y; }
        else if (real === 0 || real === 1 || real === 8) { g = b = r; a = r; }
        else if (real === 7) { r = g = b = a; }
        else if (real === 9) { r = b = g; a = g; }
        else if (real === 10) { r = g = b; a = b; }
        else if (real === 4) a = 255;
        px[d] = r; px[d + 1] = g; px[d + 2] = b; px[d + 3] = a;
      }
      this.efbTex.set(dst, { px, w, h });
      if (this.efbTex.size > 64) this.efbTex.delete(this.efbTex.keys().next().value);
      this.texCache.clear();
    }
    if (clear) {
      const cAR = this.bp[0x4f], cGB = this.bp[0x50], z = (this.bp[0x51] & 0xffffff) / 16777215;
      const col = [cAR & 255, (cGB >>> 8) & 255, cGB & 255, (cAR >>> 8) & 255];
      for (let y = y0; y < y0 + h && y < this.H; y++) for (let x = x0; x < x0 + w && x < this.W; x++) { const i = y * this.W + x; this.color.set(col, i * 4); this.depth[i] = z; }
    }
  }
}
