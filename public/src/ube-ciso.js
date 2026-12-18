// Ube change (GPL-2.0-or-later, see README): CISO support for the ahead-of-time path.
// The core reads CISO discs natively, but the AOT disc key and planner read the disc as a plain ISO image
// (GameCube magic at 0x1c), so on a .ciso they found no disc and AOT never ran. This gives them a read-only ISO
// view of a CISO file: a 0x8000-byte header ("CISO", little-endian block size, one byte per block saying whether
// the block is stored), then the stored blocks in order. Blocks that are not stored read as zeros.
const HEADER = 0x8000;
const MAP_BYTES = HEADER - 8;

export async function cisoLayout(blob) {
  if (!blob || typeof blob.slice !== "function" || blob.size < HEADER) return null;
  const h = new Uint8Array(await blob.slice(0, HEADER).arrayBuffer());
  if (h[0] !== 0x43 || h[1] !== 0x49 || h[2] !== 0x53 || h[3] !== 0x4f) return null;
  const blockSize = new DataView(h.buffer).getUint32(4, true);
  if (!blockSize || (blockSize & (blockSize - 1)) !== 0 || blockSize > (1 << 24)) return null;
  const where = new Int32Array(MAP_BYTES).fill(-1);
  let stored = 0, last = -1;
  for (let i = 0; i < MAP_BYTES; i++) if (h[8 + i]) { where[i] = stored++; last = i; }
  if (last < 0 || HEADER + stored * blockSize > blob.size) return null;
  return { blockSize, where, size: (last + 1) * blockSize };
}

function isoView(blob, layout) {
  const { blockSize, where, size } = layout;
  const read = async (start, end) => {
    start = Math.max(0, Math.min(size, start)); end = Math.max(start, Math.min(size, end));
    const out = new Uint8Array(end - start);
    let pos = start;
    while (pos < end) {
      const block = Math.floor(pos / blockSize), inBlock = pos - block * blockSize;
      const n = Math.min(blockSize - inBlock, end - pos);
      const at = where[block];
      if (at >= 0) {
        const from = HEADER + at * blockSize + inBlock;
        out.set(new Uint8Array(await blob.slice(from, from + n).arrayBuffer()), pos - start);
      }
      pos += n;
    }
    return out.buffer;
  };
  return { size, ciso: true, slice: (start = 0, end = size) => ({ arrayBuffer: () => read(start, end) }) };
}

// The ISO view of a CISO blob, or the blob itself when it is not one.
export async function asIsoView(blob) {
  try {
    const layout = await cisoLayout(blob);
    return layout ? isoView(blob, layout) : blob;
  } catch {
    return blob;
  }
}
