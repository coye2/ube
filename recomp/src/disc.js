// GameCube disc reader: plain .iso/.gcm and .ciso, plus clear errors for other formats.
// Pulls main.dol without loading the whole disc into memory.
// readSlice(start, end) -> Promise<Uint8Array>  (File.slice in the browser, fs in Node)
const GC_MAGIC = 0xc2339f3d, WII_MAGIC = 0x5d1c9ea3;
const ascii = (u8, n) => String.fromCharCode(...u8.subarray(0, n));

// Identify the container and return a reader for raw disc offsets.
export async function openDisc(readSlice, fileSize) {
  const head = await readSlice(0, 0x8000);
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const magic4 = ascii(head, 4);
  if (magic4 === 'CISO') {
    const bs = dv.getUint32(4, true), map = head.subarray(8, 0x8000), index = new Int32Array(map.length);
    let n = 0; for (let k = 0; k < map.length; k++) index[k] = map[k] ? n++ : -1;
    const read = async (a, b) => {
      const out = new Uint8Array(b - a);
      for (let pos = a; pos < b;) {
        const blk = Math.floor(pos / bs), off = pos % bs, len = Math.min(bs - off, b - pos);
        if (index[blk] >= 0) { const src = 0x8000 + index[blk] * bs + off; out.set(await readSlice(src, src + len), pos - a); }
        pos += len; // missing blocks read as zeros
      }
      return out;
    };
    return { format: 'CISO', read };
  }
  if (magic4 === 'RVZ\x01' || magic4 === 'WIA\x01') throw new Error(`This is a ${magic4.slice(0, 3)} file (compressed). Convert it to .iso or .ciso first, for example in Dolphin: right-click the game > Convert File.`);
  if (dv.getUint32(0, true) === 0xb10bc001) throw new Error('This is a .gcz file (compressed). Convert it to .iso or .ciso first, for example in Dolphin: right-click the game > Convert File.');
  if (magic4 === 'WBFS') throw new Error('This is a .wbfs file, which is used for Wii games. Only GameCube discs are supported.');
  if (head[0] === 0x37 && head[1] === 0x7a && head[2] === 0xbc && head[3] === 0xaf) throw new Error('This is a .7z archive. Extract the .iso from it first (the Files app can do this), then pick the .iso.');
  if (magic4 === 'PK\x03\x04') throw new Error('This is a .zip archive. Extract the .iso from it first (the Files app can do this), then pick the .iso.');
  return { format: 'ISO', read: readSlice };
}

function checkDol(dol) {
  const dv = new DataView(dol.buffer, dol.byteOffset, dol.byteLength);
  if (dol.length < 0x100) return false;
  const entry = dv.getUint32(0xe0);
  let entryInText = false, any = false;
  for (let k = 0; k < 18; k++) {
    const addr = dv.getUint32(0x48 + k * 4), size = dv.getUint32(0x90 + k * 4);
    if (!size) continue; any = true;
    if (addr < 0x80000000 || addr + size > 0x81800000) return false;
    if (k < 7 && entry >= addr && entry < addr + size) entryInText = true;
  }
  return any && entryInText;
}

export async function extractDol(readSlice, fileSize) {
  const disc = await openDisc(readSlice, fileSize);
  const hdr = await disc.read(0, 0x440);
  const dv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
  if (dv.getUint32(0x18) === WII_MAGIC) throw new Error('This is a Wii disc. Only GameCube discs are supported so far.');
  if (dv.getUint32(0x1c) !== GC_MAGIC) {
    const dol = await readSlice(0, Math.min(fileSize, 0x1000000));
    if (checkDol(dol)) return { id: null, name: null, format: 'DOL', dol };
    throw new Error(`This file isn't a GameCube disc image or a .dol (it starts with "${ascii(hdr, 4).replace(/[^\x20-\x7e]/g, '.')}"). Supported: .iso, .gcm, .ciso, .dol.`);
  }
  const td = new TextDecoder();
  const id = td.decode(hdr.subarray(0, 6));
  const name = td.decode(hdr.subarray(0x20, 0x20 + 0x3e0)).replace(/\0.*$/s, '');
  const dolOff = dv.getUint32(0x420);
  const dh = await disc.read(dolOff, dolOff + 0x100);
  const ddv = new DataView(dh.buffer, dh.byteOffset, dh.byteLength);
  let size = 0x100;
  for (let k = 0; k < 18; k++) size = Math.max(size, ddv.getUint32(k * 4) + ddv.getUint32(0x90 + k * 4));
  const dol = await disc.read(dolOff, dolOff + size);
  if (!checkDol(dol)) throw new Error(`Found ${name} (${id}) but its main.dol looks damaged.`);
  return { id, name, format: disc.format, dol, disc, header: hdr };
}

// Synchronous disc reader for the hardware model (DI DMA happens in the middle of guest code).
// readSync(start, end) -> Uint8Array, e.g. FileReaderSync over File.slice in a worker.
export function openDiscSync(readSync) {
  const head = readSync(0, 0x8000);
  if (String.fromCharCode(...head.subarray(0, 4)) !== 'CISO') return { readSync: (off, len) => readSync(off, off + len) };
  const bs = new DataView(head.buffer, head.byteOffset).getUint32(4, true), map = head.subarray(8, 0x8000), index = new Int32Array(map.length);
  let n = 0; for (let k = 0; k < map.length; k++) index[k] = map[k] ? n++ : -1;
  return { readSync(off, len) {
    const out = new Uint8Array(len);
    for (let pos = off; pos < off + len;) {
      const blk = Math.floor(pos / bs), o = pos % bs, l = Math.min(bs - o, off + len - pos);
      if (index[blk] >= 0) { const src = 0x8000 + index[blk] * bs + o; out.set(readSync(src, src + l), pos - off); }
      pos += l;
    }
    return out;
  } };
}
