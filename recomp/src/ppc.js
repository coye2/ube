import { decodeFp, FP_X31, fpuStep, Fprs } from './fpu.js';
// Gekko (GameCube PowerPC) decoder, reference interpreter and DOL loader.
// The interpreter is the ground truth the recompiler is tested against.

export const RAM_MASK = 0x01ffffff;        // 32 MiB window; 0x80000000/0xC0000000 mirrors fold onto it
export const STATE = 0;                    // CPU state block at the bottom of linear memory (short wasm offsets)
export const RAM_BASE = 0x10000;           // guest RAM starts here
export const LOCKED = 0x01800000;          // 16 KiB locked cache (0xE0000000) lives past the 24 MiB of RAM
export const phys = (a) => ((a >>> 24) === 0xe0 ? LOCKED + (a & 0x3fff) : a & RAM_MASK) + RAM_BASE;
export const isMMIO = (a) => (a >>> 26) === 0x33;   // 0xCC000000-0xCFFFFFFF hardware registers
export const S_SR = 0x1a00, S_TICK = 0x1800;        // segment registers, run-budget counter
export const S = { LR: 128, CTR: 132, CR: 136, XER: 140, PC: 144, MSR: 148, FPSCR: 152, FPR: 0x200, SPR: 0x400 };
export const ARAM_BASE = RAM_BASE + RAM_MASK + 1;   // 16 MiB audio RAM, in linear memory so threads share it
export const HWS_BASE = ARAM_BASE + 0x1000000;      // 1 MiB: serialized hardware/runtime state passed between thread workers
export const GXS_BASE = HWS_BASE + 0x100000;       // GX register state (CP/BP/XF) + one-frame FIFO capture, shared by all workers
export const GXS_SIZE = 0x700000;                 // ... + memory card A image (512 KiB) at 0x660000, dirty flag Int32 at 0x9f40, audio ring + DSP voice state at 0x6e0000 (src/audio.js)
export const CARD_OFF = 0x660000, CARD_SIZE = 0x80000;               // + live frame recording slot at 0x220000 and the finished frame at 0x440000 (double buffer)
export const GXS_PAD = 0x9f00;                  // controller state written by the page (Int32: buttons, stickX, stickY, cX, cY, L, R)
export const MEM_PAGES = (GXS_BASE + GXS_SIZE) / 65536;
export const S_DECW = 0x1808;               // count of decrementer writes (mtdec arms the timer even with an unchanged value)
export const S_RESUME = 0x1804, S_RUN = 0x1c00, S_THR = 0x1c10; // pending resume pc, running worker id, ctx->worker table

const ARITH = new Set([8, 10, 11, 40, 75, 104, 136, 138, 200, 202, 232, 234, 235, 266, 459, 491]);

const X31 = {
  0: 'cmp', 32: 'cmpl', 4: 'tw', 20: 'lwarx', 150: 'stwcx.', 210: 'mtsr', 242: 'mtsrin', 306: 'tlbie', 566: 'tlbsync', 595: 'mfsr', 659: 'mfsrin', 8: 'subfc', 10: 'addc', 11: 'mulhwu', 19: 'mfcr', 23: 'lwzx', 24: 'slw', 26: 'cntlzw',
  28: 'and', 40: 'subf', 54: 'dcbst', 55: 'lwzux', 60: 'andc', 75: 'mulhw', 83: 'mfmsr', 86: 'dcbf', 87: 'lbzx',
  104: 'neg', 119: 'lbzux', 124: 'nor', 136: 'subfe', 138: 'adde', 144: 'mtcrf', 146: 'mtmsr', 151: 'stwx',
  183: 'stwux', 200: 'subfze', 202: 'addze', 215: 'stbx', 232: 'subfme', 234: 'addme', 235: 'mullw', 246: 'dcbtst',
  247: 'stbux', 266: 'add', 278: 'dcbt', 279: 'lhzx', 284: 'eqv', 311: 'lhzux', 316: 'xor', 339: 'mfspr',
  343: 'lhax', 371: 'mftb', 375: 'lhaux', 407: 'sthx', 412: 'orc', 439: 'sthux', 444: 'or', 459: 'divwu',
  467: 'mtspr', 470: 'dcbi', 476: 'nand', 491: 'divw', 536: 'srw', 598: 'sync', 792: 'sraw', 824: 'srawi',
  534: 'lwbrx', 662: 'stwbrx', 790: 'lhbrx', 918: 'sthbrx', 854: 'eieio', 922: 'extsh', 954: 'extsb', 982: 'icbi', 1014: 'dcbz',
};
const X19 = { 0: 'mcrf', 16: 'bclr', 50: 'rfi', 33: 'crnor', 129: 'crandc', 150: 'isync', 193: 'crxor', 225: 'crnand',
  257: 'crand', 289: 'creqv', 417: 'crorc', 449: 'cror', 528: 'bcctr' };
const PRIMARY = { 3: 'twi', 7: 'mulli', 8: 'subfic', 10: 'cmpli', 11: 'cmpi', 12: 'addic', 13: 'addic.', 14: 'addi', 15: 'addis',
  16: 'bc', 17: 'sc', 18: 'b', 20: 'rlwimi', 21: 'rlwinm', 23: 'rlwnm', 24: 'ori', 25: 'oris', 26: 'xori', 27: 'xoris',
  28: 'andi.', 29: 'andis.', 32: 'lwz', 33: 'lwzu', 34: 'lbz', 35: 'lbzu', 36: 'stw', 37: 'stwu', 38: 'stb',
  39: 'stbu', 40: 'lhz', 41: 'lhzu', 42: 'lha', 43: 'lhau', 44: 'sth', 45: 'sthu', 46: 'lmw', 47: 'stmw' };

export const NOPS = new Set(['dcbst', 'dcbf', 'dcbtst', 'dcbt', 'dcbi', 'icbi', 'sync', 'eieio', 'isync', 'tw', 'twi', 'tlbie', 'tlbsync']);

export function decode(w, pc = 0) {
  w >>>= 0;
  const op6 = w >>> 26;
  const i = {
    pc, w, op: null,
    d: (w >>> 21) & 31, a: (w >>> 16) & 31, b: (w >>> 11) & 31,
    simm: (w << 16) >> 16, uimm: w & 0xffff, rc: (op6 === 31 || op6 === 20 || op6 === 21 || op6 === 23) ? w & 1 : 0,
    mb: (w >>> 6) & 31, me: (w >>> 1) & 31, crf: (w >>> 23) & 7, crfS: (w >>> 18) & 7,
    bd: ((w & 0xfffc) << 16) >> 16, li: ((w & 0x03fffffc) << 6) >> 6, aa: (w >>> 1) & 1, lk: w & 1,
    spr: ((w >>> 16) & 31) | (((w >>> 11) & 31) << 5), crm: (w >>> 12) & 0xff,
  };
  if (op6 === 31) {
    let xo = (w >>> 1) & 0x3ff;
    if (xo >= 512 && ARITH.has(xo - 512)) xo -= 512; // OE=1 form; XER[OV] not modelled yet
    i.op = X31[xo] ?? FP_X31[xo] ?? null;
  } else if (op6 === 19) i.op = X19[(w >>> 1) & 0x3ff] ?? null;
  else if (op6 === 4 || op6 === 59 || op6 === 63 || (op6 >= 48 && op6 <= 61)) i.op = decodeFp(op6, w) ?? null;
  else i.op = PRIMARY[op6] ?? null;
  if (op6 === 16 || op6 === 18) i.target = ((i.aa ? 0 : pc) + (op6 === 18 ? i.li : i.bd)) >>> 0;
  return i;
}

export function mask(mb, me) {
  const a = 0xffffffff >>> mb, b = (0xffffffff << (31 - me)) >>> 0;
  return (mb <= me ? a & b : a | b) >>> 0;
}
const rotl = (x, n) => ((x << n) | (x >>> ((32 - n) & 31))) >>> 0 & 0xffffffff;
const rotl32 = (x, n) => (n & 31) === 0 ? x >>> 0 : (((x << (n & 31)) | (x >>> (32 - (n & 31)))) >>> 0);

export function isBranch(op) { return op === 'b' || op === 'bc' || op === 'bclr' || op === 'bcctr'; }

// ---------------- Reference interpreter ----------------
export class Interp {
  constructor(mem /* Uint8Array over the shared buffer */, host = {}) {
    this.m = mem; this.dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    this.r = new Int32Array(32); this.f = new Fprs(); this.fpscr = 0; this.lr = 0; this.ctr = 0; this.cr = 0; this.xer = 0; this.pc = 0;
    this.host = host;
  }
  ld32(a) { return isMMIO(a) ? this.host.mmioRead(a >>> 0, 4) >>> 0 : this.dv.getUint32(phys(a)); }
  ld16(a) { return isMMIO(a) ? this.host.mmioRead(a >>> 0, 2) & 0xffff : this.dv.getUint16(phys(a)); }
  ld8(a) { return isMMIO(a) ? this.host.mmioRead(a >>> 0, 1) & 0xff : this.dv.getUint8(phys(a)); }
  st32(a, v) { if (isMMIO(a)) this.host.mmioWrite(a >>> 0, 4, v >>> 0); else this.dv.setUint32(phys(a), v >>> 0); }
  st16(a, v) { if (isMMIO(a)) this.host.mmioWrite(a >>> 0, 2, v & 0xffff); else this.dv.setUint16(phys(a), v & 0xffff); }
  st8(a, v) { if (isMMIO(a)) this.host.mmioWrite(a >>> 0, 1, v & 0xff); else this.dv.setUint8(phys(a), v & 0xff); }
  get ca() { return (this.xer >>> 29) & 1; }
  set ca(c) { this.xer = ((this.xer & ~0x20000000) | ((c & 1) << 29)) >>> 0; }
  setcr(f, nib) { const s = 28 - 4 * f; this.cr = ((this.cr & ~(0xf << s)) | (nib << s)) >>> 0; }
  cmp(f, x, y, uns) {
    const lt = uns ? (x >>> 0) < (y >>> 0) : (x | 0) < (y | 0);
    const gt = uns ? (x >>> 0) > (y >>> 0) : (x | 0) > (y | 0);
    this.setcr(f, (lt ? 8 : gt ? 4 : 2) | (this.xer >>> 31));
  }
  crbit(b) { return (this.cr >>> (31 - b)) & 1; }
  setcrbit(b, v) { const s = 31 - b; this.cr = ((this.cr & ~(1 << s)) | ((v & 1) << s)) >>> 0; }
  add3(x, y, c) { const s = (x >>> 0) + (y >>> 0) + c; this.ca = s > 0xffffffff ? 1 : 0; return s | 0; }

  // Run until pc === stopAt. Returns instructions executed.
  run(stopAt, limit = 1e8) {
    let n = 0;
    while (this.pc !== stopAt) { this.step(); if (++n > limit) throw new Error('interp: step limit'); }
    return n;
  }
  step() {
    const pc = this.pc, i = decode(this.ld32(pc), pc), r = this.r;
    let next = (pc + 4) >>> 0, res = null, dst = i.d;
    const A0 = i.a ? r[i.a] : 0;
    const ea = (A0 + i.simm) >>> 0, eax = ((i.a ? r[i.a] : 0) + r[i.b]) >>> 0;
    switch (i.op) {
      case 'addi': res = A0 + i.simm; break;
      case 'addis': res = A0 + (i.simm << 16); break;
      case 'addic': res = this.add3(r[i.a], i.simm, 0); break;
      case 'addic.': res = this.add3(r[i.a], i.simm, 0); i.rc = 1; break;
      case 'subfic': res = this.add3(~r[i.a], i.simm, 1); break;
      case 'mulli': res = Math.imul(r[i.a], i.simm); break;
      case 'add': res = r[i.a] + r[i.b]; break;
      case 'addc': res = this.add3(r[i.a], r[i.b], 0); break;
      case 'adde': res = this.add3(r[i.a], r[i.b], this.ca); break;
      case 'addze': res = this.add3(r[i.a], 0, this.ca); break;
      case 'addme': res = this.add3(r[i.a], -1, this.ca); break;
      case 'subf': res = r[i.b] - r[i.a]; break;
      case 'subfc': res = this.add3(~r[i.a], r[i.b], 1); break;
      case 'subfe': res = this.add3(~r[i.a], r[i.b], this.ca); break;
      case 'subfze': res = this.add3(~r[i.a], 0, this.ca); break;
      case 'subfme': res = this.add3(~r[i.a], -1, this.ca); break;
      case 'neg': res = -r[i.a]; break;
      case 'mullw': res = Math.imul(r[i.a], r[i.b]); break;
      case 'mulhw': res = Number((BigInt(r[i.a]) * BigInt(r[i.b])) >> 32n) | 0; break;
      case 'mulhwu': res = Number((BigInt(r[i.a] >>> 0) * BigInt(r[i.b] >>> 0)) >> 32n) | 0; break;
      case 'divw': { const x = r[i.a], y = r[i.b];
        res = (y === 0 || (x === -0x80000000 && y === -1)) ? (x < 0 ? -1 : 0) : (x / y) | 0; break; }
      case 'divwu': { const x = r[i.a] >>> 0, y = r[i.b] >>> 0; res = y === 0 ? 0 : Math.floor(x / y) | 0; break; }
      // logical: result goes to rA
      case 'ori': dst = i.a; res = r[i.d] | i.uimm; break;
      case 'oris': dst = i.a; res = r[i.d] | (i.uimm << 16); break;
      case 'xori': dst = i.a; res = r[i.d] ^ i.uimm; break;
      case 'xoris': dst = i.a; res = r[i.d] ^ (i.uimm << 16); break;
      case 'andi.': dst = i.a; res = r[i.d] & i.uimm; i.rc = 1; break;
      case 'andis.': dst = i.a; res = r[i.d] & (i.uimm << 16); i.rc = 1; break;
      case 'and': dst = i.a; res = r[i.d] & r[i.b]; break;
      case 'andc': dst = i.a; res = r[i.d] & ~r[i.b]; break;
      case 'or': dst = i.a; res = r[i.d] | r[i.b]; break;
      case 'orc': dst = i.a; res = r[i.d] | ~r[i.b]; break;
      case 'xor': dst = i.a; res = r[i.d] ^ r[i.b]; break;
      case 'nor': dst = i.a; res = ~(r[i.d] | r[i.b]); break;
      case 'nand': dst = i.a; res = ~(r[i.d] & r[i.b]); break;
      case 'eqv': dst = i.a; res = ~(r[i.d] ^ r[i.b]); break;
      case 'extsb': dst = i.a; res = (r[i.d] << 24) >> 24; break;
      case 'extsh': dst = i.a; res = (r[i.d] << 16) >> 16; break;
      case 'cntlzw': dst = i.a; res = Math.clz32(r[i.d]); break;
      case 'slw': { dst = i.a; const n = r[i.b] & 63; res = n > 31 ? 0 : r[i.d] << n; break; }
      case 'srw': { dst = i.a; const n = r[i.b] & 63; res = n > 31 ? 0 : (r[i.d] >>> n) | 0; break; }
      case 'sraw': case 'srawi': { dst = i.a; const n = i.op === 'srawi' ? i.b : r[i.b] & 63, x = r[i.d];
        if (n > 31) { res = x >> 31; this.ca = x < 0 ? 1 : 0; }
        else { res = x >> n; this.ca = (x < 0 && n && (x & ((1 << n) - 1)) !== 0) ? 1 : 0; } break; }
      case 'rlwinm': dst = i.a; res = rotl32(r[i.d], i.b) & mask(i.mb, i.me); break;
      case 'rlwnm': dst = i.a; res = rotl32(r[i.d], r[i.b] & 31) & mask(i.mb, i.me); break;
      case 'rlwimi': { dst = i.a; const m = mask(i.mb, i.me); res = (rotl32(r[i.d], i.b) & m) | (r[i.a] & ~m); break; }
      case 'cmpi': this.cmp(i.crf, r[i.a], i.simm, false); break;
      case 'cmpli': this.cmp(i.crf, r[i.a], i.uimm, true); break;
      case 'cmp': this.cmp(i.crf, r[i.a], r[i.b], false); break;
      case 'cmpl': this.cmp(i.crf, r[i.a], r[i.b], true); break;
      // loads / stores
      case 'lwz': res = this.ld32(ea); break;
      case 'lwzu': res = this.ld32(ea); r[i.a] = ea; break;
      case 'lwzx': res = this.ld32(eax); break;
      case 'lwbrx': { const v = this.ld32(eax); res = (v << 24 | (v & 0xff00) << 8 | v >>> 8 & 0xff00 | v >>> 24) >>> 0; break; }
      case 'lhbrx': { const v = this.ld16(eax); res = (v & 0xff) << 8 | v >>> 8; break; }
      case 'lwzux': res = this.ld32(eax); r[i.a] = eax; break;
      case 'lbz': res = this.ld8(ea); break;
      case 'lbzu': res = this.ld8(ea); r[i.a] = ea; break;
      case 'lbzx': res = this.ld8(eax); break;
      case 'lbzux': res = this.ld8(eax); r[i.a] = eax; break;
      case 'lhz': res = this.ld16(ea); break;
      case 'lhzu': res = this.ld16(ea); r[i.a] = ea; break;
      case 'lhzx': res = this.ld16(eax); break;
      case 'lhzux': res = this.ld16(eax); r[i.a] = eax; break;
      case 'lha': res = (this.ld16(ea) << 16) >> 16; break;
      case 'lhau': res = (this.ld16(ea) << 16) >> 16; r[i.a] = ea; break;
      case 'lhax': res = (this.ld16(eax) << 16) >> 16; break;
      case 'lhaux': res = (this.ld16(eax) << 16) >> 16; r[i.a] = eax; break;
      case 'stw': this.st32(ea, r[i.d]); break;
      case 'stwu': this.st32(ea, r[i.d]); r[i.a] = ea; break;
      case 'stwx': this.st32(eax, r[i.d]); break;
      case 'stwbrx': { const v = r[i.d]; this.st32(eax, (v << 24 | (v & 0xff00) << 8 | v >>> 8 & 0xff00 | v >>> 24) >>> 0); break; }
      case 'sthbrx': { const v = r[i.d]; this.st16(eax, (v & 0xff) << 8 | v >>> 8 & 0xff); break; }
      case 'stwux': this.st32(eax, r[i.d]); r[i.a] = eax; break;
      case 'stb': this.st8(ea, r[i.d]); break;
      case 'stbu': this.st8(ea, r[i.d]); r[i.a] = ea; break;
      case 'stbx': this.st8(eax, r[i.d]); break;
      case 'stbux': this.st8(eax, r[i.d]); r[i.a] = eax; break;
      case 'sth': this.st16(ea, r[i.d]); break;
      case 'sthu': this.st16(ea, r[i.d]); r[i.a] = ea; break;
      case 'sthx': this.st16(eax, r[i.d]); break;
      case 'sthux': this.st16(eax, r[i.d]); r[i.a] = eax; break;
      case 'lmw': for (let k = i.d, a = ea; k < 32; k++, a += 4) r[k] = this.ld32(a); break;
      case 'stmw': for (let k = i.d, a = ea; k < 32; k++, a += 4) this.st32(a, r[k]); break;
      case 'dcbz': { const a = eax & ~31; for (let k = 0; k < 32; k += 4) this.st32(a + k, 0); break; }
      // SPR / CR
      case 'mfspr': res = i.spr === 8 ? this.lr : i.spr === 9 ? this.ctr : i.spr === 1 ? this.xer
        : this.dv.getUint32(STATE + S.SPR + i.spr * 4, true); break;
      case 'mtspr': if (i.spr === 8) this.lr = r[i.d] >>> 0; else if (i.spr === 9) this.ctr = r[i.d] >>> 0;
        else if (i.spr === 1) this.xer = r[i.d] >>> 0; else { this.dv.setUint32(STATE + S.SPR + i.spr * 4, r[i.d] >>> 0, true); if (i.spr === 22) this.dv.setUint32(STATE + S_DECW, this.dv.getUint32(STATE + S_DECW, true) + 1, true); } break;
      case 'mfcr': res = this.cr; break;
      case 'mtcrf': { let m = 0; for (let f = 0; f < 8; f++) if (i.crm & (0x80 >> f)) m |= 0xf << (28 - 4 * f);
        this.cr = ((r[i.d] & m) | (this.cr & ~m)) >>> 0; break; }
      case 'mcrf': this.setcr(i.crf, (this.cr >>> (28 - 4 * i.crfS)) & 0xf); break;
      case 'crand': case 'crandc': case 'creqv': case 'crnand': case 'crnor': case 'cror': case 'crorc': case 'crxor': {
        const x = this.crbit(i.a), y = this.crbit(i.b);
        const v = { crand: x & y, crandc: x & ~y, creqv: ~(x ^ y), crnand: ~(x & y), crnor: ~(x | y), cror: x | y, crorc: x | ~y, crxor: x ^ y }[i.op];
        this.setcrbit(i.d, v & 1); break; }
      case 'lwarx': res = this.ld32(eax); break;
      case 'stwcx.': this.st32(eax, r[i.d]); this.setcr(0, 2 | (this.xer >>> 31)); break;
      case 'mtsr': this.dv.setUint32(STATE + S_SR + (i.a & 15) * 4, r[i.d] >>> 0, true); break;
      case 'mtsrin': this.dv.setUint32(STATE + S_SR + (r[i.b] >>> 28) * 4, r[i.d] >>> 0, true); break;
      case 'mfsr': res = this.dv.getUint32(STATE + S_SR + (i.a & 15) * 4, true); break;
      case 'mfsrin': res = this.dv.getUint32(STATE + S_SR + (r[i.b] >>> 28) * 4, true); break;
      case 'rfi': this.dv.setUint32(STATE + S.MSR, this.dv.getUint32(STATE + S.SPR + 27 * 4, true), true);
        next = this.dv.getUint32(STATE + S.SPR + 26 * 4, true) & ~3; break;
      case 'mfmsr': res = this.dv.getUint32(STATE + S.MSR, true); break;
      case 'mtmsr': this.dv.setUint32(STATE + S.MSR, r[i.d] >>> 0, true); break;
      case 'mftb': res = this.host.mftb ? this.host.mftb(i.spr) : 0; break;
      case 'sc': this.host.sc?.(this); break;
      // branches
      case 'b': if (i.lk) this.lr = next; next = i.target; break;
      case 'bc': case 'bclr': case 'bcctr': {
        const BO = i.d;
        if (i.op !== 'bcctr' && !(BO & 4)) this.ctr = (this.ctr - 1) >>> 0;
        const ctrOk = (BO & 4) || ((this.ctr !== 0) !== !!(BO & 2));
        const condOk = (BO & 16) || (this.crbit(i.a) === ((BO >> 3) & 1));
        const tgt = i.op === 'bc' ? i.target : i.op === 'bclr' ? this.lr & ~3 : this.ctr & ~3;
        if (i.lk) this.lr = next;
        if (ctrOk && condOk) next = tgt >>> 0;
        break; }
      default:
        if (NOPS.has(i.op)) break;
        if (i.op && fpuStep(this, i)) break;
        throw new Error(`interp: unimplemented ${i.op ?? 'opcode'} ${i.w.toString(16).padStart(8, '0')} @${pc.toString(16)}`);
    }
    if (res !== null) {
      r[dst] = res;
      if (i.rc) this.setcr(0, ((res | 0) < 0 ? 8 : (res | 0) > 0 ? 4 : 2) | (this.xer >>> 31));
    } else if (i.rc && /^(sraw|srawi)$/.test(i.op)) { /* handled above via res */ }
    this.pc = next;
  }
}

// ---------------- DOL ----------------
export function parseDol(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sections = [];
  for (let k = 0; k < 18; k++) {
    const off = dv.getUint32(k * 4), addr = dv.getUint32(0x48 + k * 4), size = dv.getUint32(0x90 + k * 4);
    if (size) sections.push({ text: k < 7, off, addr, size });
  }
  return { sections, bssAddr: dv.getUint32(0xd8), bssSize: dv.getUint32(0xdc), entry: dv.getUint32(0xe0) };
}
export function loadDol(dol, bytes, mem) {
  for (const s of dol.sections) mem.set(bytes.subarray(s.off, s.off + s.size), phys(s.addr));
}
