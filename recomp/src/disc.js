// GameCube disc image (.iso/.gcm) reader: pulls main.dol without loading the whole disc.
// readSlice(start, end) -> Promise<Uint8Array>  (File.slice in the browser, fs in Node)
const GC_MAGIC = 0xc2339f3d, WII_MAGIC = 0x5d1c9ea3;

export async function extractDol(readSlice, fileSize) {
  const hdr = await readSlice(0, 0x440);
  const dv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
  if (dv.getUint32(0x18) === WII_MAGIC) throw new Error('This is a Wii disc. Only GameCube discs are supported so far.');
  if (dv.getUint32(0x1c) !== GC_MAGIC) {
    // Not a disc: treat as a bare .dol
    return { id: null, name: null, dol: await readSlice(0, fileSize) };
  }
  const td = new TextDecoder();
  const id = td.decode(hdr.subarray(0, 6));
  const name = td.decode(hdr.subarray(0x20, 0x20 + 0x3e0)).replace(/\0.*$/s, '');
  const dolOff = dv.getUint32(0x420);
  const dh = await readSlice(dolOff, dolOff + 0x100);
  const ddv = new DataView(dh.buffer, dh.byteOffset, dh.byteLength);
  let size = 0x100;
  for (let k = 0; k < 18; k++) size = Math.max(size, ddv.getUint32(k * 4) + ddv.getUint32(0x90 + k * 4));
  return { id, name, dol: await readSlice(dolOff, dolOff + size) };
}
