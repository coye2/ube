// WebGL2 GX renderer: same command parsing, vertex loading and transforms as GXRaster (CPU), but triangles go to the
// GPU with a TEV fragment shader (up to 16 stages, 8 textures, konst colours, swap tables, comparison modes, alpha test).
// The EFB is a framebuffer at `scale` x native resolution; EFB copies to textures stay on the GPU (found by address);
// EFB copies to the XFB are presented on the canvas. Consecutive draws with the same state are batched.
import { GXRaster } from './gx-raster.js';

const VS = `#version 300 es
in vec4 aPos; in vec4 aC0; in vec4 aC1; in vec3 aT0; in vec3 aT1; in vec3 aT2; in vec3 aT3; in vec3 aT4; in vec3 aT5; in vec3 aT6; in vec3 aT7;
out vec4 vC0; out vec4 vC1; out vec3 vT0; out vec3 vT1; out vec3 vT2; out vec3 vT3; out vec3 vT4; out vec3 vT5; out vec3 vT6; out vec3 vT7;
void main() { gl_Position = aPos; vC0 = aC0; vC1 = aC1; vT0 = aT0; vT1 = aT1; vT2 = aT2; vT3 = aT3; vT4 = aT4; vT5 = aT5; vT6 = aT6; vT7 = aT7; }`;

const FS = `#version 300 es
precision highp float; precision highp int;
in vec4 vC0; in vec4 vC1; in vec3 vT0; in vec3 vT1; in vec3 vT2; in vec3 vT3; in vec3 vT4; in vec3 vT5; in vec3 vT6; in vec3 vT7;
uniform highp sampler2D uTex[8];
uniform int uStages; uniform uint uC[16]; uniform uint uA[16]; uniform uint uOrd[16]; uniform uint uKs[16];
uniform ivec4 uReg[4]; uniform ivec4 uKon[4]; uniform ivec4 uSwap[4]; uniform uint uAlpha; uniform int uConv[8];
uniform ivec4 uZW; uniform ivec2 uZ;  // z texture: weights, (bias, add?)
uniform vec4 uFog; uniform ivec4 uFogI; uniform vec3 uFogC; // A, C, -, - | sel, proj, bmag, bshift | colour
out vec4 oColor;
vec3 tcoord(uint i) { switch (int(i)) { case 0: return vT0; case 1: return vT1; case 2: return vT2; case 3: return vT3; case 4: return vT4; case 5: return vT5; case 6: return vT6; default: return vT7; } }
vec4 samp(uint m, vec2 uv) {
  vec4 c; int cv = uConv[int(m)];
  if ((cv & 16) != 0) uv.y = 1.0 - uv.y;   // EFB copies are stored bottom-up
  cv &= 15;
  switch (int(m)) { case 0: c = texture(uTex[0], uv); break; case 1: c = texture(uTex[1], uv); break; case 2: c = texture(uTex[2], uv); break; case 3: c = texture(uTex[3], uv); break;
    case 4: c = texture(uTex[4], uv); break; case 5: c = texture(uTex[5], uv); break; case 6: c = texture(uTex[6], uv); break; default: c = texture(uTex[7], uv); }
  if (cv == 1) { float y = dot(c.rgb, vec3(0.257, 0.504, 0.098)) + 16.0 / 255.0; c = vec4(y); }
  else if (cv == 2) c = vec4(c.r); else if (cv == 3) c = vec4(c.a); else if (cv == 4) c = vec4(c.g); else if (cv == 5) c = vec4(c.b); else if (cv == 6) c.a = 1.0;
  else if (cv == 7) c = vec4(c.ggg, c.r); else if (cv == 9) c = vec4(c.rrr, c.a); else if (cv == 10) c = vec4(c.bbb, c.g);   // two-byte copies read back as IA8
  return c;
}
ivec4 swz(ivec4 c, int t) { ivec4 s = uSwap[t]; return ivec4(c[s.x], c[s.y], c[s.z], c[s.w]); }
int op(int a, int b, int c, int d, uint sub, uint bias, uint scale, uint clampOn) {
  a &= 255; b &= 255; c &= 255; int cc = c + (c >> 7);
  int v = (a * (256 - cc) + b * cc) >> 8;
  v = sub != 0u ? d - v : d + v;
  v += bias == 1u ? 128 : bias == 2u ? -128 : 0;
  v = scale == 3u ? v >> 1 : scale == 1u ? v << 1 : scale == 2u ? v << 2 : v;
  return clampOn != 0u ? clamp(v, 0, 255) : clamp(v, -1024, 1023);
}
ivec3 konstC(uint s) {
  if (s < 8u) { int f[8] = int[8](255, 223, 191, 159, 128, 96, 64, 32); return ivec3(f[s]); }
  if (s >= 12u && s < 16u) return uKon[s - 12u].rgb;
  if (s >= 16u) { int v = uKon[(s - 16u) & 3u][int((s - 16u) >> 2)]; return ivec3(v); }
  return ivec3(0);
}
int konstA(uint s) {
  if (s < 8u) { int f[8] = int[8](255, 223, 191, 159, 128, 96, 64, 32); return f[s]; }
  if (s >= 16u) return uKon[(s - 16u) & 3u][int((s - 16u) >> 2)];
  return 0;
}
bool atest(uint f, int a, int r) { switch (int(f)) { case 0: return false; case 1: return a < r; case 2: return a == r; case 3: return a <= r; case 4: return a > r; case 5: return a != r; case 6: return a >= r; default: return true; } }
void main() {
  ivec4 lastTex = ivec4(0);
  ivec4 R[4]; R[0] = uReg[0]; R[1] = uReg[1]; R[2] = uReg[2]; R[3] = uReg[3];
  ivec4 c0 = ivec4(round(clamp(vC0, 0.0, 1.0) * 255.0)), c1 = ivec4(round(clamp(vC1, 0.0, 1.0) * 255.0));
  for (int s = 0; s < 16; s++) {
    if (s >= uStages) break;
    uint ord = uOrd[s], ca = uC[s], aa = uA[s], ks = uKs[s];
    uint chan = (ord >> 7) & 7u;
    ivec4 ras = chan == 0u ? c0 : chan == 1u ? c1 : ivec4(0);
    ivec4 tx = ivec4(255);
    if (((ord >> 6) & 1u) != 0u) { vec3 t = tcoord((ord >> 3) & 7u); tx = ivec4(round(samp(ord & 7u, t.xy / (t.z == 0.0 ? 1.0 : t.z)) * 255.0)); lastTex = tx; }
    ivec4 rs = swz(ras, int(aa & 3u)), ts = swz(tx, int((aa >> 2) & 3u));
    ivec3 kc = konstC(ks & 31u); int ka = konstA((ks >> 5) & 31u);
    ivec3 cs[16] = ivec3[16](R[0].rgb, ivec3(R[0].a), R[1].rgb, ivec3(R[1].a), R[2].rgb, ivec3(R[2].a), R[3].rgb, ivec3(R[3].a),
      ts.rgb, ivec3(ts.a), rs.rgb, ivec3(rs.a), ivec3(255), ivec3(128), kc, ivec3(0));
    int as[8] = int[8](R[0].a, R[1].a, R[2].a, R[3].a, ts.a, rs.a, ka, 0);
    ivec3 A = cs[(ca >> 12) & 15u], B = cs[(ca >> 8) & 15u], C = cs[(ca >> 4) & 15u], D = cs[ca & 15u];
    uint cb = (ca >> 16) & 3u, csub = (ca >> 18) & 1u, ccl = (ca >> 19) & 1u, csc = (ca >> 20) & 3u, cd = (ca >> 22) & 3u;
    ivec3 cr;
    ivec3 A8 = A & 255, B8 = B & 255;
    if (cb == 3u) {
      uint mode = (csc << 1) | csub; A = A8; B = B8;
      if (mode >= 6u) { for (int j = 0; j < 3; j++) cr[j] = clamp(D[j] + ((csub != 0u ? A[j] == B[j] : A[j] > B[j]) ? C[j] : 0), 0, 255); }
      else {
        int pa = mode < 2u ? A.r : mode < 4u ? (A.r | (A.g << 8)) : (A.r | (A.g << 8) | (A.b << 16));
        int pb = mode < 2u ? B.r : mode < 4u ? (B.r | (B.g << 8)) : (B.r | (B.g << 8) | (B.b << 16));
        bool t = (mode & 1u) != 0u ? pa == pb : pa > pb;
        cr = clamp(D + (t ? C : ivec3(0)), 0, 255);
      }
    } else cr = ivec3(op(A.r, B.r, C.r, D.r, csub, cb, csc, ccl), op(A.g, B.g, C.g, D.g, csub, cb, csc, ccl), op(A.b, B.b, C.b, D.b, csub, cb, csc, ccl));
    int aA = as[(aa >> 13) & 7u], aB = as[(aa >> 10) & 7u], aC = as[(aa >> 7) & 7u], aD = as[(aa >> 4) & 7u];
    uint ab = (aa >> 16) & 3u, asub = (aa >> 18) & 1u, acl = (aa >> 19) & 1u, asc = (aa >> 20) & 3u, ad = (aa >> 22) & 3u;
    int ar;
    if (ab == 3u) {
      uint am = (asc << 1) | asub; bool t;
      if (am >= 6u) t = (am & 1u) != 0u ? (aA & 255) == (aB & 255) : (aA & 255) > (aB & 255);
      else {
        int pa = am < 2u ? A8.r : am < 4u ? (A8.r | (A8.g << 8)) : (A8.r | (A8.g << 8) | (A8.b << 16));
        int pb = am < 2u ? B8.r : am < 4u ? (B8.r | (B8.g << 8)) : (B8.r | (B8.g << 8) | (B8.b << 16));
        t = (am & 1u) != 0u ? pa == pb : pa > pb;
      }
      ar = clamp(aD + (t ? (aC & 255) : 0), 0, 255);
    } else ar = op(aA, aB, aC, aD, asub, ab, asc, acl);
    R[cd].rgb = cr; R[ad].a = ar;
  }
  ivec4 o = clamp(R[0], 0, 255);
  uint at = uAlpha; int r0 = int(at & 255u), r1 = int((at >> 8) & 255u);
  bool p0 = atest((at >> 16) & 7u, o.a, r0), p1 = atest((at >> 19) & 7u, o.a, r1);
  uint lg = (at >> 22) & 3u;
  bool pass = lg == 0u ? (p0 && p1) : lg == 1u ? (p0 || p1) : lg == 2u ? (p0 != p1) : (p0 == p1);
  if (!pass) discard;
#ifdef ZTEX
  {  // z texture (BP 0xF4/0xF5): depth from the last sampled texel, replacing or added to the rasterized z
    int zc = lastTex.r * uZW.x + lastTex.g * uZW.y + lastTex.b * uZW.z + lastTex.a * uZW.w + uZ.x;
    if (uZ.y != 0) zc += int(gl_FragCoord.z * 16777215.0);
    gl_FragDepth = float(clamp(zc, 0, 16777215)) / 16777215.0;
  }
#endif
  vec3 col = vec3(o.rgb);
  if (uFogI.x >= 2) {    // GX fog: eye-space depth from the 24-bit z, then the selected curve; blend towards the fog colour
    int zc = int(gl_FragCoord.z * 16777215.0);
    float ze = uFogI.y == 0 ? (uFog.x * 16777216.0) / float(uFogI.z - (zc >> uFogI.w)) : uFog.x * float(zc) / 16777216.0;
    ze -= uFog.y;
    float f = clamp(ze, 0.0, 1.0);
    if (uFogI.x == 4) f = 1.0 - exp2(-8.0 * f); else if (uFogI.x == 5) f = 1.0 - exp2(-8.0 * f * f);
    else if (uFogI.x == 6) f = exp2(-8.0 * (1.0 - f)); else if (uFogI.x == 7) f = exp2(-8.0 * (1.0 - f) * (1.0 - f));
    col = mix(col, uFogC, f);
  }
  oColor = vec4(col / 255.0, float(o.a) / 255.0);
}`;

const BLIT_VS = `#version 300 es
in vec2 aP; out vec2 vUV; uniform vec4 uRect;
void main() { vUV = uRect.xy + (aP * 0.5 + 0.5) * uRect.zw; gl_Position = vec4(aP, 0.0, 1.0); }`;
const BLIT_FS = `#version 300 es
precision highp float; in vec2 vUV; uniform sampler2D uSrc; out vec4 o;
void main() { o = vec4(texture(uSrc, vUV).rgb, 1.0); }`;

// EFB depth copied to a texture: the 24-bit z split into bytes (R = high, G = middle, B = low)
const DEPTH_FS = `#version 300 es
precision highp float; in vec2 vUV; uniform highp sampler2D uSrc; out vec4 o;
void main() { uint z = uint(clamp(texture(uSrc, vUV).r, 0.0, 1.0) * 16777215.0); o = vec4(float(z >> 16) / 255.0, float((z >> 8) & 255u) / 255.0, float(z & 255u) / 255.0, 1.0); }`;

const clamp255 = (q) => (q < 0 ? 0 : q > 255 ? 1 : q / 255);
const FLOATS = 4 + 4 + 4 + 8 * 3;   // clip pos, c0, c1, 8 texcoords (u, v, q)
const COMPS = [1, 1, 2, 2, 4, 0, 0, 0];
const WHITE = new Float64Array([255, 255, 255, 255]);
const f32s = new Float32Array(1), u32s = new Uint32Array(f32s.buffer);
function rdc(a, o, fmt, s) {
  switch (fmt) {
    case 0: return a[o] * s;
    case 1: return ((a[o] << 24) >> 24) * s;
    case 2: return ((a[o] << 8) | a[o + 1]) * s;
    case 3: return ((((a[o] << 8) | a[o + 1]) << 16) >> 16) * s;
    default: u32s[0] = ((a[o] << 24) | (a[o + 1] << 16) | (a[o + 2] << 8) | a[o + 3]) >>> 0; return f32s[0];
  }
}
function rdcol(a, o, fmt, out) {
  const b0 = a[o], b1 = a[o + 1];
  switch (fmt) {
    case 0: { const v = (b0 << 8) | b1; out[0] = ((v >> 11) & 31) * 255 / 31; out[1] = ((v >> 5) & 63) * 255 / 63; out[2] = (v & 31) * 255 / 31; out[3] = 255; return; }
    case 1: case 2: out[0] = b0; out[1] = b1; out[2] = a[o + 2]; out[3] = 255; return;
    case 3: out[0] = (b0 >> 4) * 17; out[1] = (b0 & 15) * 17; out[2] = (b1 >> 4) * 17; out[3] = (b1 & 15) * 17; return;
    case 4: { const v = (b0 << 16) | (b1 << 8) | a[o + 2]; out[0] = ((v >> 18) & 63) * 255 / 63; out[1] = ((v >> 12) & 63) * 255 / 63; out[2] = ((v >> 6) & 63) * 255 / 63; out[3] = (v & 63) * 255 / 63; return; }
    default: out[0] = b0; out[1] = b1; out[2] = a[o + 2]; out[3] = a[o + 3];
  }
}

export class GXGL extends GXRaster {
  constructor(ram, state, gl, { scale = 1 } = {}) {
    super(ram, state, { scale });
    this.color = new Uint8Array(4); this.depth = new Float32Array(1);   // the EFB lives on the GPU
    this.gl = gl;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    const prog = (vs, fs) => { const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p)); return p; };
    this.progZ = prog(VS, FS.replace('precision highp float;', '#define ZTEX\nprecision highp float;'));
    this.prog = prog(VS, FS); this.blit = prog(BLIT_VS, BLIT_FS);
    const names = ['uZW', 'uZ', 'uFog', 'uFogI', 'uFogC', 'uStages', 'uC', 'uA', 'uOrd', 'uKs', 'uReg', 'uKon', 'uSwap', 'uAlpha', 'uConv', 'uTex'];
    const locs = (p) => { const u = {}; for (const n of names) u[n] = gl.getUniformLocation(p, n); gl.useProgram(p); gl.uniform1iv(u.uTex, [0, 1, 2, 3, 4, 5, 6, 7]); return u; };
    this.uZ = locs(this.progZ); this.u0 = locs(this.prog); this.u = this.u0;
    const P = this.prog; gl.useProgram(P);
    this.vao = gl.createVertexArray(); gl.bindVertexArray(this.vao);
    this.vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    this.ibo = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);   // part of this VAO
    const attr = (name, size, off) => { const l = gl.getAttribLocation(P, name); if (l < 0) return; gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, size, gl.FLOAT, false, FLOATS * 4, off * 4); };
    attr('aPos', 4, 0); attr('aC0', 4, 4); attr('aC1', 4, 8); for (let t = 0; t < 8; t++) attr('aT' + t, 3, 12 + 3 * t);
    this.blitVao = gl.createVertexArray(); gl.bindVertexArray(this.blitVao);
    const bb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const bl = gl.getAttribLocation(this.blit, 'aP'); gl.enableVertexAttribArray(bl); gl.vertexAttribPointer(bl, 2, gl.FLOAT, false, 0, 0);
    // EFB
    this.efbColor = this.newTex(this.W, this.H);
    this.efbDepth = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.efbDepth);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, this.W, this.H, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.depthProg = prog(BLIT_VS, DEPTH_FS);
    this.fbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.efbColor, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.efbDepth, 0);
    gl.clearColor(0, 0, 0, 1); gl.clearDepth(1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this.copyFbo = gl.createFramebuffer();
    this.glTex = new Map(); this.efbTexGL = new Map();
    this.batch = { key: null, data: new Float32Array(FLOATS * 65536), n: 0, idx: new Uint32Array(65536 * 6), ni: 0 };
    this.white = this.newTex(1, 1, new Uint8Array([255, 255, 255, 255]));
    this.presented = 0;
  }
  newTex(w, h, px = null, { repeatS = false, repeatT = false, mirrorS = false, mirrorT = false, linear = false } = {}) {
    const gl = this.gl, t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const wrap = (rep, mir) => (mir ? gl.MIRRORED_REPEAT : rep ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap(repeatS, mirrorS)); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap(repeatT, mirrorT));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, linear ? gl.LINEAR : gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, linear ? gl.LINEAR : gl.NEAREST);
    return t;
  }
  reset(state) { super.reset(state); this.batch.key = null; this.batch.n = 0; this.batch.ni = 0; this.xfDirty = true; this.stateVer = (this.stateVer | 0) + 1; }

  // texture unit -> { tex, conv }
  glTexture(map) {
    const u = map & 3, hi = map >= 4 ? 0x20 : 0, gl = this.gl;
    const mode0 = this.bp[0x80 + hi + u], img0 = this.bp[0x88 + hi + u], img3 = this.bp[0x94 + hi + u], tlut = this.bp[0x98 + hi + u];
    const w = (img0 & 0x3ff) + 1, h = ((img0 >>> 10) & 0x3ff) + 1, fmt = (img0 >>> 20) & 15, addr = (img3 & 0xffffff) << 5;
    const opts = { repeatS: (mode0 & 3) === 1, mirrorS: (mode0 & 3) === 2, repeatT: ((mode0 >>> 2) & 3) === 1, mirrorT: ((mode0 >>> 2) & 3) === 2, linear: !!(mode0 & 0x10) };
    const ec = this.efbTexGL.get(addr);
    if (ec) {
      const k = `${mode0}`;
      if (ec.mode !== k) { gl.bindTexture(gl.TEXTURE_2D, ec.tex); const wrap = (r, m) => (m ? gl.MIRRORED_REPEAT : r ? gl.REPEAT : gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap(opts.repeatS, opts.mirrorS)); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap(opts.repeatT, opts.mirrorT)); ec.mode = k; }
      return { tex: ec.tex, conv: ec.conv, key: 'e' + addr };
    }
    // a cheap content hash of the first bytes catches textures rewritten in RAM
    let hsh = 0; const base = addr & 0x1ffffff; for (let k = 0; k < 64; k += 4) hsh = (hsh * 31 + ((this.ram[base + k] << 24) | (this.ram[base + k + 1] << 16) | (this.ram[base + k + 2] << 8) | this.ram[base + k + 3])) | 0;
    const key = `${addr}:${w}:${h}:${fmt}:${tlut}:${mode0}:${hsh}`;
    let t = this.glTex.get(key);
    if (!t) {
      const d = this.decodeTexture(addr, w, h, fmt, tlut, mode0);
      t = { tex: this.newTex(w, h, d.px, opts), conv: 0, key };
      this.glTex.set(key, t);
      if (this.glTex.size > 800) { const [k0, v0] = this.glTex.entries().next().value; gl.deleteTexture(v0.tex); this.glTex.delete(k0); }
    }
    return t;
  }

  draw(prim, fmt, L, b, start, count) {
    this.stats.draws++; if (this.xfDirty || !this.X) { this.X = this.xfCtx(); this.xfDirty = false; }
    if (prim !== 0x80 && prim !== 0x88 && prim !== 0x90 && prim !== 0x98 && prim !== 0xa0) return;
    const key = this.stateVer | 0;   // any BP write (blend, TEV, textures, ...) starts a new batch
    if (key !== this.batch.key) { this.flush(); this.batch.key = key; this.batchState = this.captureState(); }
    if (((this.bp[0x00] >>> 14) & 3) === 3) return;   // cull all
    const B = this.batch;
    if (B.n + count > 65536 || B.ni + count * 3 > B.idx.length) this.flush();
    // clip-space positions (GX viewport folded in): the GPU clips at the near plane, so the sky dome and
    // anything crossing the camera plane draws correctly; culling is done by the GPU too
    const X = this.X, vp = X.vp, S = X.S, W = this.W, H = this.H;
    const ax = vp[0] * S * 2 / W, bx = (vp[3] - 342) * S * 2 / W - 1, ay = -vp[1] * S * 2 / H, by = 1 - (vp[4] - 342) * S * 2 / H;
    const az = 2 * vp[2] / 16777216, bz = 2 * vp[5] / 16777216 - 1;
    // each vertex is decoded and transformed once, straight into the batch; triangles are indices
    const d = B.data, base = B.n;
    const v = this.sv ??= { pos: new Float64Array(3), nrm: new Float64Array(3), hasNrm: false, col: [new Float64Array(4), new Float64Array(4)], hasCol: [false, false], tex: [...Array(8)].map(() => new Float64Array(2)), hasTex: 0, texmtx: new Int32Array(8), pnmtx: 0 };
    for (let k = 0; k < count; k++) {
      this.loadFast(L, b, start + k * L.size, v);
      const p = this.transformFast(v), o = (base + k) * FLOATS, w = p.cw;
      d[o] = ax * p.cx + bx * w; d[o + 1] = ay * p.cy + by * w;
      let z = az * p.cz + bz * w; if (w > 0 && z > w * 0.999999) z = w * 0.999999;   // no far clipping (GX clamps depth)
      d[o + 2] = z; d[o + 3] = w;
      const c0 = p.c0, c1 = p.c1, tc = p.tc;
      d[o + 4] = c0[0] / 255; d[o + 5] = c0[1] / 255; d[o + 6] = c0[2] / 255; d[o + 7] = c0[3] / 255;
      d[o + 8] = c1[0] / 255; d[o + 9] = c1[1] / 255; d[o + 10] = c1[2] / 255; d[o + 11] = c1[3] / 255;
      for (let q = 0; q < 24; q++) d[o + 12 + q] = tc[q];
    }
    B.n += count;
    const I = B.idx; let ni = B.ni;
    if (prim === 0x80 || prim === 0x88) for (let k = 0; k + 3 < count; k += 4) { const q = base + k; I[ni++] = q; I[ni++] = q + 1; I[ni++] = q + 2; I[ni++] = q; I[ni++] = q + 2; I[ni++] = q + 3; }
    else if (prim === 0x90) for (let k = 0; k + 2 < count; k += 3) { const q = base + k; I[ni++] = q; I[ni++] = q + 1; I[ni++] = q + 2; }
    else if (prim === 0x98) for (let k = 0; k + 2 < count; k++) { const q = base + k; if (k & 1) { I[ni++] = q + 1; I[ni++] = q; } else { I[ni++] = q; I[ni++] = q + 1; } I[ni++] = q + 2; }
    else for (let k = 1; k + 1 < count; k++) { I[ni++] = base; I[ni++] = base + k; I[ni++] = base + k + 1; }
    this.stats.tris += (ni - B.ni) / 3; B.ni = ni;
  }
  // Allocation-free vertex decode into the scratch vertex v
  loadFast(L, b, at, v) {
    const cp = this.cp, ram = this.ram, cpA = cp[0x30], cpB = cp[0x40];
    v.pnmtx = cpA & 63;
    for (let t = 0; t < 4; t++) v.texmtx[t] = (cpA >>> (6 + 6 * t)) & 63;
    for (let t = 4; t < 8; t++) v.texmtx[t] = (cpB >>> (6 * (t - 4))) & 63;
    v.hasNrm = false; v.hasCol[0] = v.hasCol[1] = false; v.hasTex = 0; v.pos[2] = 0;
    const attrs = L.attrs;
    for (let ai = 0; ai < attrs.length; ai++) {
      const a = attrs[ai], kind = a.kind;
      const kc = a.kc ?? (a.kc = kind === 'pos' ? 1 : kind === 'col0' ? 2 : kind === 'col1' ? 3 : kind === 'nrm' ? 4 : kind === 'pnmtx' ? 5 : (a.t !== undefined && kind[3] === 'm') ? 6 : a.t !== undefined ? 7 : 0);
      let arr = b, off = at + a.off;
      if (a.desc >= 2 && a.arr !== undefined) {
        const idx = a.desc === 2 ? b[off] : (b[off] << 8) | b[off + 1];
        arr = ram; off = ((cp[0xa0 + a.arr] & 0x1ffffff) + idx * (cp[0xb0 + a.arr] & 0xff)) & 0x1ffffff;
      }
      if (kc === 1) { const sz = COMPS[a.fmt], s = 2 ** -a.sh; for (let k = 0; k < a.cnt; k++) v.pos[k] = rdc(arr, off + k * sz, a.fmt, s); }
      else if (kc === 2 || kc === 3) { const ci = kc - 2; rdcol(arr, off, a.fmt, v.col[ci]); v.hasCol[ci] = true; }
      else if (kc === 4) { const sz = COMPS[a.fmt], s = a.fmt === 1 ? 1 / 64 : a.fmt === 3 ? 1 / 16384 : 1; for (let k = 0; k < 3; k++) v.nrm[k] = rdc(arr, off + k * sz, a.fmt, s); v.hasNrm = true; }
      else if (kc === 5) v.pnmtx = b[at + a.off] & 63;
      else if (kc === 6) v.texmtx[a.t] = b[at + a.off] & 63;
      else if (kc === 7) { const sz = COMPS[a.fmt], s = 2 ** -a.sh, tt = v.tex[a.t]; tt[0] = rdc(arr, off, a.fmt, s); tt[1] = a.cnt > 1 ? rdc(arr, off + sz, a.fmt, s) : 0; v.hasTex |= 1 << a.t; }
    }
  }
  // Allocation-free transform of the scratch vertex (same maths as GXRaster.transform)
  transformFast(v) {
    if (this.xffSrc !== this.xf) { this.xffSrc = this.xf; this.xff = new Float32Array(this.xf.buffer, this.xf.byteOffset, this.xf.length); }
    const X = this.X, xf = this.xff, p = v.pos, r = v.pnmtx * 4;
    const out = this.tout ??= { cx: 0, cy: 0, cz: 0, cw: 0, c0: new Float64Array(4), c1: new Float64Array(4), tc: new Float32Array(24), n: new Float64Array(3) };
    const ex = xf[r] * p[0] + xf[r + 1] * p[1] + xf[r + 2] * p[2] + xf[r + 3];
    const ey = xf[r + 4] * p[0] + xf[r + 5] * p[1] + xf[r + 6] * p[2] + xf[r + 7];
    const ez = xf[r + 8] * p[0] + xf[r + 9] * p[1] + xf[r + 10] * p[2] + xf[r + 11];
    const P = X.P;
    if (!X.ortho) { out.cx = P[0] * ex + P[1] * ez; out.cy = P[2] * ey + P[3] * ez; out.cz = P[4] * ez + P[5]; out.cw = -ez; }
    else { out.cx = P[0] * ex + P[1]; out.cy = P[2] * ey + P[3]; out.cz = P[4] * ez + P[5]; out.cw = 1; }
    const tc = out.tc;
    for (let t = 0; t < 8; t++) {
      const o = 3 * t;
      if (t >= X.nt) { tc[o] = 0; tc[o + 1] = 0; tc[o + 2] = 1; continue; }
      const g = X.tg[t];
      let s0 = 0, s1 = 0, s2 = 1;
      if (g.src === 0) { s0 = p[0]; s1 = p[1]; s2 = p[2]; }
      else if (g.src >= 5 && g.src <= 12) { if (v.hasTex & (1 << (g.src - 5))) { const q = v.tex[g.src - 5]; s0 = q[0]; s1 = q[1]; } }
      else if (g.src === 1 && v.hasNrm) { s0 = v.nrm[0]; s1 = v.nrm[1]; s2 = v.nrm[2]; }
      else if ((g.src === 2 || g.src === 3) && v.hasCol[g.src - 2]) { const cc = v.col[g.src - 2]; s0 = cc[0] / 255; s1 = cc[1] / 255; }
      if (g.type !== 0) { tc[o] = s0; tc[o + 1] = s1; tc[o + 2] = 1; continue; }
      const m = v.texmtx[t] * 4;
      let u = xf[m] * s0 + xf[m + 1] * s1 + xf[m + 2] * s2 + xf[m + 3], w = xf[m + 4] * s0 + xf[m + 5] * s1 + xf[m + 6] * s2 + xf[m + 7], q = 1;
      if (g.proj) q = xf[m + 8] * s0 + xf[m + 9] * s1 + xf[m + 10] * s2 + xf[m + 11];
      if (g.post >= 0) {
        const pm = 0x500 + g.post * 4;
        let a = u, b = w, cq = q; if (g.norm) { const l = Math.hypot(a, b, cq) || 1; a /= l; b /= l; cq /= l; }
        u = xf[pm] * a + xf[pm + 1] * b + xf[pm + 2] * cq + xf[pm + 3]; w = xf[pm + 4] * a + xf[pm + 5] * b + xf[pm + 6] * cq + xf[pm + 7]; q = xf[pm + 8] * a + xf[pm + 9] * b + xf[pm + 10] * cq + xf[pm + 11];
      }
      tc[o] = u; tc[o + 1] = w; tc[o + 2] = q || 1;
    }
    let hasN = false; const n = out.n;
    if (X.lights.length && v.hasNrm) {
      const nr = 0x400 + (v.pnmtx % 32) * 3, nn = v.nrm;
      const nx = xf[nr] * nn[0] + xf[nr + 1] * nn[1] + xf[nr + 2] * nn[2], ny = xf[nr + 3] * nn[0] + xf[nr + 4] * nn[1] + xf[nr + 5] * nn[2], nz = xf[nr + 6] * nn[0] + xf[nr + 7] * nn[1] + xf[nr + 8] * nn[2];
      const l = Math.hypot(nx, ny, nz) || 1; n[0] = nx / l; n[1] = ny / l; n[2] = nz / l; hasN = true;
    }
    for (let k = 0; k < 2; k++) {
      const ch = X.ch[k], dst = k ? out.c1 : out.c0;
      const vc = v.hasCol[k] ? v.col[k] : (k === 1 && v.hasCol[0]) ? v.col[0] : WHITE;
      const mat = (ch.ctl & 1) ? vc : ch.mat;
      dst[0] = mat[0]; dst[1] = mat[1]; dst[2] = mat[2]; dst[3] = (ch.actl & 1) ? vc[3] : ch.mat[3];
      for (let pass = 0; pass < 2; pass++) {
        const alpha = pass === 1, ctl = alpha ? ch.actl : ch.ctl;
        if (!(ctl & 2)) continue;
        const amb = (ctl & 0x40) ? (v.hasCol[0] ? v.col[0] : WHITE) : ch.amb, mask = alpha ? ch.amask : ch.mask;
        let ar = alpha ? 0 : amb[0], ag = alpha ? 0 : amb[1], ab = alpha ? 0 : amb[2], aa = alpha ? amb[3] : 0;
        const dfn = (ctl >>> 7) & 3, attn = (ctl >>> 9) & 3;
        for (let i = 0; i < 8; i++) {
          if (!(mask & (1 << i))) continue;
          const L = X.lights[i]; if (!L) continue;
          let lx = L.pos[0] - ex, ly = L.pos[1] - ey, lz = L.pos[2] - ez;
          const d2 = lx * lx + ly * ly + lz * lz, d = Math.sqrt(d2) || 1; lx /= d; ly /= d; lz /= d;
          let dif = 1;
          if (dfn && hasN) { dif = n[0] * lx + n[1] * ly + n[2] * lz; if (dfn === 2 && dif < 0) dif = 0; }
          let at = 1;
          if (attn === 3) { let cs = -(lx * L.dir[0] + ly * L.dir[1] + lz * L.dir[2]); if (cs < 0) cs = 0;
            const ang = Math.max(0, L.a[0] + L.a[1] * cs + L.a[2] * cs * cs), den = L.k[0] + L.k[1] * d + L.k[2] * d2; at = den > 0 ? ang / den : ang; }
          else if (attn === 1 && hasN) { const h = Math.max(0, n[0] * L.dir[0] + n[1] * L.dir[1] + n[2] * L.dir[2]);
            const ang = Math.max(0, L.a[0] + L.a[1] * h + L.a[2] * h * h), den = L.k[0] + L.k[1] * h + L.k[2] * h * h; at = den > 0 ? ang / den : ang;
            dif = dfn ? (n[0] * L.pos[0] + n[1] * L.pos[1] + n[2] * L.pos[2] > 0 ? 1 : 0) : 1; }
          const f = dif * at;
          if (alpha) aa += L.col[3] * f; else { ar += L.col[0] * f; ag += L.col[1] * f; ab += L.col[2] * f; }
        }
        if (alpha) dst[3] *= clamp255(aa); else { dst[0] *= clamp255(ar); dst[1] *= clamp255(ag); dst[2] *= clamp255(ab); }
      }
    }
    return out;
  }
  stateKey() {
    const bp = this.bp, n = ((bp[0x00] >>> 10) & 15) + 1;
    let k = `${bp[0xf4]},${bp[0xf5]},${bp[0x43] & 7},${bp[0x00]},${bp[0x40]},${bp[0x41]},${bp[0x20]},${bp[0x21]},${bp[0x59]},${bp[0xf3]},${bp[0xee]},${bp[0xef]},${bp[0xf0]},${bp[0xf1]},${bp[0xf2]}`;
    for (let s = 0; s < n; s++) k += `|${bp[0xc0 + 2 * s]},${bp[0xc1 + 2 * s]}`;
    for (let r = 0x28; r < 0x30; r++) k += ',' + bp[r];
    for (let r = 0xf6; r < 0xfe; r++) k += ',' + bp[r];
    for (let r = 0; r < 4; r++) k += ',' + this.tregs[r].join(':') + ',' + this.kregs[r].join(':');
    for (let m = 0; m < 4; m++) k += `,${bp[0x80 + m]},${bp[0x88 + m]},${bp[0x94 + m]},${bp[0x98 + m]},${bp[0xa0 + m]},${bp[0xa8 + m]},${bp[0xb4 + m]},${bp[0xb8 + m]}`;
    return k;
  }
  captureState() {
    const bp = this.bp, n = ((bp[0x00] >>> 10) & 15) + 1, st = { n, C: [], A: [], O: [], K: [], tex: [] };
    const used = new Set();
    for (let s = 0; s < n; s++) {
      const ord = bp[0x28 + (s >> 1)] >>> ((s & 1) * 12), texmap = ord & 7, texcoord = (ord >>> 3) & 7, texen = (ord >>> 6) & 1, chan = (ord >>> 7) & 7;
      const kselW = bp[0xf6 + (s >> 1)] >>> ((s & 1) * 10);
      st.C.push(bp[0xc0 + 2 * s]); st.A.push(bp[0xc1 + 2 * s]); st.O.push(texmap | (texcoord << 3) | (texen << 6) | (chan << 7)); st.K.push(((kselW >>> 4) & 31) | (((kselW >>> 9) & 31) << 5));
      if (texen) used.add(texmap);
    }
    for (let m = 0; m < 8; m++) st.tex[m] = used.has(m) ? this.glTexture(m) : null;
    st.swap = [0, 1, 2, 3].map((t) => { const lo = bp[0xf6 + 2 * t], hi = bp[0xf7 + 2 * t]; return [lo & 3, (lo >>> 2) & 3, hi & 3, (hi >>> 2) & 3]; });
    st.reg = this.tregs.map((r) => r.slice()); st.kon = this.kregs.map((r) => r.slice());
    st.alpha = bp[0xf3]; st.z = bp[0x40]; st.blend = bp[0x41]; st.cull = (bp[0x00] >>> 14) & 3; st.hasAlpha = (bp[0x43] & 7) === 1;
    const zt = bp[0xf5]; st.zop = (zt >>> 2) & 3; st.zw = [[0, 0, 0, 1], [1, 0, 0, 256], [65536, 256, 1, 0], [0, 0, 0, 0]][zt & 3]; st.zbias = bp[0xf4] & 0xffffff;
    // fog: A (0xEE) and C (0xF1) are 20-bit floats (sign, 8-bit exponent, 11-bit mantissa)
    const f20 = (v) => { const b = (((v >>> 19) & 1) << 31) | (((v >>> 11) & 0xff) << 23) | ((v & 0x7ff) << 12); return new Float32Array(new Uint32Array([b >>> 0]).buffer)[0]; };
    const f1 = bp[0xf1], fc = bp[0xf2];
    st.fog = [f20(bp[0xee]), f20(f1), 0, 0]; st.fogI = [(f1 >>> 21) & 7, (f1 >>> 20) & 1, bp[0xef] & 0xffffff, bp[0xf0] & 31];
    st.fogC = [(fc >>> 16) & 255, (fc >>> 8) & 255, fc & 255];
    const sc0 = bp[0x20], sc1 = bp[0x21], soff = bp[0x59], S = this.s;
    const offx = ((soff & 0x3ff) << 1) - 342, offy = (((soff >>> 10) & 0x3ff) << 1) - 342;
    const x0 = Math.max(0, Math.floor(((sc0 >>> 12 & 0x7ff) - 342 - offx) * S)), y0 = Math.max(0, Math.floor(((sc0 & 0x7ff) - 342 - offy) * S));
    const x1 = Math.min(this.W, Math.ceil(((sc1 >>> 12 & 0x7ff) - 342 - offx + 1) * S)), y1 = Math.min(this.H, Math.ceil(((sc1 & 0x7ff) - 342 - offy + 1) * S));
    st.scissor = [x0, this.H - y1, Math.max(0, x1 - x0), Math.max(0, y1 - y0)];
    return st;
  }
  flush() {
    const B = this.batch, gl = this.gl, st = this.batchState;
    if (!B.ni || !st) { B.n = 0; B.ni = 0; return; }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo); gl.viewport(0, 0, this.W, this.H);
    const zp = st.zop === 1 || st.zop === 2;
    gl.useProgram(zp ? this.progZ : this.prog); this.u = zp ? this.uZ : this.u0; gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo); gl.bufferData(gl.ARRAY_BUFFER, B.data.subarray(0, B.n * FLOATS), gl.STREAM_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, B.idx.subarray(0, B.ni), gl.STREAM_DRAW);
    const u = this.u, pad = (a, n, f = 0) => { const r = a.slice(0, n); while (r.length < n) r.push(f); return r; };
    gl.uniform1i(u.uStages, st.n);
    gl.uniform1uiv(u.uC, pad(st.C, 16)); gl.uniform1uiv(u.uA, pad(st.A, 16)); gl.uniform1uiv(u.uOrd, pad(st.O, 16)); gl.uniform1uiv(u.uKs, pad(st.K, 16));
    gl.uniform4iv(u.uReg, st.reg.flat()); gl.uniform4iv(u.uKon, st.kon.flat()); gl.uniform4iv(u.uSwap, st.swap.flat());
    gl.uniform1ui(u.uAlpha, st.alpha >>> 0);
    gl.uniform4iv(u.uZW, st.zw); gl.uniform2i(u.uZ, st.zbias, st.zop === 1 ? 1 : 0);
    gl.uniform4fv(u.uFog, st.fog); gl.uniform4iv(u.uFogI, st.fogI); gl.uniform3fv(u.uFogC, st.fogC);
    gl.uniform1iv(u.uConv, st.tex.map((t) => (t ? t.conv : 0)));
    for (let m = 0; m < 8; m++) { gl.activeTexture(gl.TEXTURE0 + m); gl.bindTexture(gl.TEXTURE_2D, st.tex[m] ? st.tex[m].tex : this.white); }
    // depth
    const z = st.z;
    if (z & 1) { gl.enable(gl.DEPTH_TEST); gl.depthFunc([gl.NEVER, gl.LESS, gl.EQUAL, gl.LEQUAL, gl.GREATER, gl.NOTEQUAL, gl.GEQUAL, gl.ALWAYS][(z >>> 1) & 7]); gl.depthMask(!!((z >>> 4) & 1)); }
    else { gl.disable(gl.DEPTH_TEST); gl.depthMask(false); }
    // blending / colour writes
    const bm = st.blend;
    gl.colorMask(!!(bm & 8), !!(bm & 8), !!(bm & 8), !!(bm & 16) && st.hasAlpha);
    if (bm & 1) {
      const F = [gl.ZERO, gl.ONE, null, null, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.DST_ALPHA, gl.ONE_MINUS_DST_ALPHA];
      const sf = (bm >>> 8) & 7, df = (bm >>> 5) & 7;
      gl.enable(gl.BLEND);
      if ((bm >>> 11) & 1) { gl.blendEquation(gl.FUNC_REVERSE_SUBTRACT); gl.blendFunc(gl.ONE, gl.ONE); }
      else { gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(sf === 2 ? gl.DST_COLOR : sf === 3 ? gl.ONE_MINUS_DST_COLOR : F[sf], df === 2 ? gl.SRC_COLOR : df === 3 ? gl.ONE_MINUS_SRC_COLOR : F[df]); }
    } else gl.disable(gl.BLEND);
    if (st.cull === 1) { gl.enable(gl.CULL_FACE); gl.cullFace(gl.FRONT); } else if (st.cull === 2) { gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); } else gl.disable(gl.CULL_FACE);
    gl.enable(gl.SCISSOR_TEST); gl.scissor(...st.scissor);
    gl.drawElements(gl.TRIANGLES, B.ni, gl.UNSIGNED_INT, 0); this.stats.batches = (this.stats.batches ?? 0) + 1;
    B.n = 0; B.ni = 0;
  }

  efbCopy(v) {
    this.flush();
    this.stats.copies++;
    const gl = this.gl, toXfb = (v >>> 14) & 1, clear = (v >>> 11) & 1;
    const src = this.bp[0x49], size = this.bp[0x4a], S = this.s;
    const x0 = Math.floor((src & 0x3ff) * S), y0 = Math.floor(((src >>> 10) & 0x3ff) * S);
    const w = Math.max(1, Math.min(this.W - x0, Math.round(((size & 0x3ff) + 1) * S))), h = Math.max(1, Math.min(this.H - y0, Math.round((((size >>> 10) & 0x3ff) + 1) * S)));
    if (toXfb) { this.present(x0, y0, w, h); this.frames.push({ w, h }); }
    else {
      const fmt = (v >>> 3) & 15, real = (fmt >> 1) | ((fmt & 1) << 3), inten = (v >>> 15) & 1, dst = (this.bp[0x4b] & 0xffffff) << 5;
      const depth = (this.bp[0x43] & 7) === 3;                 // PE format Z24: the copy reads depth
      let e = this.efbTexGL.get(dst);
      if (!e || e.w !== w || e.h !== h) { if (e) gl.deleteTexture(e.tex); e = { tex: this.newTex(w, h, null, { linear: !depth }), w, h, mode: null }; this.efbTexGL.set(dst, e); }
      // how the copied bytes read back when sampled with the matching texture format (two-byte copies as IA8)
      const conv = depth ? ({ 0: 2, 1: 2, 8: 2, 3: 7, 11: 7, 9: 4, 10: 5, 12: 10, 6: 0 })[real] ?? 2
        : inten && real <= 3 ? 1 : ({ 0: 2, 1: 2, 8: 2, 2: 9, 3: 9, 7: 3, 9: 4, 10: 5, 11: 7, 12: 10, 4: 6, 5: 0, 6: 0 })[real] ?? 0;
      e.conv = 16 | conv;
      if (depth) {
        const fb = this.copyFbo; gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, e.tex, 0);
        gl.viewport(0, 0, w, h); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.colorMask(true, true, true, true);
        gl.useProgram(this.depthProg); gl.bindVertexArray(this.blitVao);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.efbDepth);
        gl.uniform1i(gl.getUniformLocation(this.depthProg, 'uSrc'), 0);
        gl.uniform4f(gl.getUniformLocation(this.depthProg, 'uRect'), x0 / this.W, 1 - (y0 + h) / this.H, w / this.W, h / this.H);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
        gl.bindTexture(gl.TEXTURE_2D, e.tex);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, x0, this.H - y0 - h, w, h);
      }
      if (this.efbTexGL.size > 64) { const [k0, v0] = this.efbTexGL.entries().next().value; gl.deleteTexture(v0.tex); this.efbTexGL.delete(k0); }
    }
    if (clear) {
      const cAR = this.bp[0x4f], cGB = this.bp[0x50], zc = (this.bp[0x51] & 0xffffff) / 16777215;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.enable(gl.SCISSOR_TEST); gl.scissor(x0, this.H - y0 - h, w, h);
      gl.colorMask(true, true, true, true); gl.depthMask(true);
      gl.clearColor((cAR & 255) / 255, ((cGB >>> 8) & 255) / 255, (cGB & 255) / 255, (this.bp[0x43] & 7) === 1 ? ((cAR >>> 8) & 255) / 255 : 1);
      gl.clearDepth(zc); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    }
  }
  present(x0, y0, w, h) {
    const gl = this.gl, cv = gl.canvas;
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, w, h);
    gl.disable(gl.SCISSOR_TEST); gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.colorMask(true, true, true, true);
    gl.useProgram(this.blit); gl.bindVertexArray(this.blitVao);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.efbColor);
    gl.uniform1i(gl.getUniformLocation(this.blit, 'uSrc'), 0);
    gl.uniform4f(gl.getUniformLocation(this.blit, 'uRect'), x0 / this.W, 1 - (y0 + h) / this.H, w / this.W, h / this.H);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    this.presented++;
  }
  // the TEV/texture lookups above use the CPU path only for decoding; per-pixel work is on the GPU
  prepareTev() {}
}
