// Minimal WebAssembly binary module builder (no dependencies).
export const T = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, v128: 0x7b };

export function uleb(n, out = []) {
  n >>>= 0;
  do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n);
  return out;
}
export function sleb(n, out = []) {
  n |= 0;
  while (true) {
    const b = n & 0x7f; n >>= 7;
    if ((n === 0 && !(b & 0x40)) || (n === -1 && (b & 0x40))) { out.push(b); return out; }
    out.push(b | 0x80);
  }
}
const str = (s) => { const b = [...new TextEncoder().encode(s)]; return [...uleb(b.length), ...b]; };
const vec = (items) => [...uleb(items.length), ...items.flat()];
const app = (out, arr) => { for (let i = 0; i < arr.length; i++) out.push(arr[i]); };
const section = (id, bytes) => [id, ...uleb(bytes.length), ...bytes];

// Opcodes used by the recompiler.
export const OP = {
  unreachable: 0x00, block: 0x02, loop: 0x03, if: 0x04, else: 0x05, end: 0x0b,
  br: 0x0c, br_if: 0x0d, br_table: 0x0e, return: 0x0f, call: 0x10, call_indirect: 0x11,
  drop: 0x1a, select: 0x1b,
  local_get: 0x20, local_set: 0x21, local_tee: 0x22,
  i32_load: 0x28, i32_load8_u: 0x2d, i32_load16_u: 0x2f, i32_store: 0x36, i32_store8: 0x3a, i32_store16: 0x3b,
  i32_const: 0x41,
  i32_eqz: 0x45, i32_eq: 0x46, i32_ne: 0x47, i32_lt_s: 0x48, i32_lt_u: 0x49, i32_gt_s: 0x4a, i32_gt_u: 0x4b,
  i32_le_s: 0x4c, i32_le_u: 0x4d, i32_ge_s: 0x4e, i32_ge_u: 0x4f,
  i32_clz: 0x67, i32_add: 0x6a, i32_sub: 0x6b, i32_mul: 0x6c, i32_div_s: 0x6d, i32_div_u: 0x6e,
  i32_and: 0x71, i32_or: 0x72, i32_xor: 0x73, i32_shl: 0x74, i32_shr_s: 0x75, i32_shr_u: 0x76,
  i32_rotl: 0x77, i32_rotr: 0x78,
  i64_extend_i32_s: 0xac, i64_extend_i32_u: 0xad, i32_wrap_i64: 0xa7,
  i64_mul: 0x7e, i64_shr_u: 0x88, i64_shr_s: 0x87, i64_const: 0x42,
  i32_extend8_s: 0xc0, i32_extend16_s: 0xc1,
};
export const VOID = 0x40;

export class ModuleBuilder {
  constructor() { this.types = []; this.imports = []; this.funcs = []; this.exports = []; this.memImport = null; this.tableImport = null; this.elems = []; }
  type(params, results) {
    const key = params.join(',') + '>' + results.join(',');
    let i = this.types.findIndex((t) => t.key === key);
    if (i < 0) { i = this.types.length; this.types.push({ key, params, results }); }
    return i;
  }
  importFunc(mod, name, params, results) {
    if (this.funcs.length) throw new Error('imports must precede functions');
    this.imports.push({ mod, name, kind: 0, type: this.type(params, results) });
    return this.imports.filter((x) => x.kind === 0).length - 1;
  }
  importMemory(mod, name, minPages, shared = false) { this.memImport = { mod, name, minPages, shared }; }
  importTable(mod, name, minSize) { this.tableImport = { mod, name, minSize }; }
  elem(slot, funcIdx) { this.elems.push([slot, funcIdx]); }
  numImportedFuncs() { return this.imports.filter((x) => x.kind === 0).length; }
  // Reserve a function index; body filled later.
  declare(params, results) {
    const idx = this.numImportedFuncs() + this.funcs.length;
    this.funcs.push({ type: this.type(params, results), locals: [], body: null });
    return idx;
  }
  define(idx, locals, body) {
    const f = this.funcs[idx - this.numImportedFuncs()];
    // compress locals into runs and store the finished body as bytes (keeps memory small)
    const runs = [];
    for (const t of locals) { const r = runs[runs.length - 1]; if (r && r[1] === t) r[0]++; else runs.push([1, t]); }
    const head = vec(runs.map(([n, t]) => [...uleb(n), t]));
    const len = head.length + body.length + 1, pre = uleb(len);
    const b = new Uint8Array(pre.length + len);
    b.set(pre, 0); b.set(head, pre.length); b.set(body, pre.length + head.length); b[b.length - 1] = OP.end;
    f.bytes = b;
  }
  exportFunc(name, idx) { this.exports.push({ name, kind: 0, idx }); }

  build() {
    const parts = [new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0, 0, 0])];
    const sec = (id, bytes) => { parts.push(new Uint8Array([id, ...uleb(bytes.length)])); parts.push(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)); };
    sec(1, vec(this.types.map((t) => [0x60, ...vec(t.params.map((x) => [x])), ...vec(t.results.map((x) => [x]))])));
    const imps = this.imports.map((im) => [...str(im.mod), ...str(im.name), 0x00, ...uleb(im.type)]);
    if (this.memImport) imps.push([...str(this.memImport.mod), ...str(this.memImport.name), 0x02, ...(this.memImport.shared ? [0x03, ...uleb(this.memImport.minPages), ...uleb(this.memImport.minPages)] : [0x00, ...uleb(this.memImport.minPages)])]);
    if (this.tableImport) imps.push([...str(this.tableImport.mod), ...str(this.tableImport.name), 0x01, 0x70, 0x00, ...uleb(this.tableImport.minSize)]);
    sec(2, vec(imps));
    sec(3, vec(this.funcs.map((f) => uleb(f.type))));
    sec(7, vec(this.exports.map((e) => [...str(e.name), e.kind, ...uleb(e.idx)])));
    if (this.elems.length) sec(9, vec(this.elems.map(([slot, fi]) => [0x00, OP.i32_const, ...sleb(slot), OP.end, ...uleb(1), ...uleb(fi)])));
    // code section, assembled from per-function byte arrays
    let total = 0; for (const f of this.funcs) total += f.bytes.length;
    const cnt = uleb(this.funcs.length), code = new Uint8Array(cnt.length + total);
    code.set(cnt, 0); let off = cnt.length;
    for (const f of this.funcs) { code.set(f.bytes, off); off += f.bytes.length; f.bytes = null; }
    sec(10, code);
    let n = 0; for (const p of parts) n += p.length;
    const out = new Uint8Array(n); off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }
}
