// A CISO disc as a plain ISO Blob, without copying it. A CISO file is a 0x8000-byte header ("CISO", a little-endian
// block size, then one byte per block saying whether that block is stored) followed by the stored blocks in order.
// The result is a Blob made of slices of the original file, with one shared block of zeros standing in for every
// block that is not stored, so reading it reads the original file and nothing is duplicated in storage or memory.
// Used for engines that cannot read CISO themselves (the Cube engine).
const HEADER = 0x8000;

export async function isCiso(file) {
  if (!file || file.size < HEADER) return false;
  const m = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  return m[0] === 0x43 && m[1] === 0x49 && m[2] === 0x53 && m[3] === 0x4f;
}

export async function cisoAsIsoBlob(file) {
  const h = new Uint8Array(await file.slice(0, HEADER).arrayBuffer());
  const blockSize = new DataView(h.buffer).getUint32(4, true);
  if (!blockSize || (blockSize & (blockSize - 1)) !== 0) throw new Error('This CISO file has a damaged header.');
  let last = -1;
  for (let i = HEADER - 9; i >= 0; i--) if (h[8 + i]) { last = i; break; }
  if (last < 0) throw new Error('This CISO file has no data.');
  const zero = new Blob([new Uint8Array(blockSize)]);
  const parts = [];
  let stored = 0, runStart = -1;
  const flush = (end) => { if (runStart >= 0) { parts.push(file.slice(HEADER + runStart * blockSize, HEADER + end * blockSize)); runStart = -1; } };
  for (let i = 0; i <= last; i++) {
    if (h[8 + i]) { if (runStart < 0) runStart = stored; stored++; }
    else { flush(stored); parts.push(zero); }
  }
  flush(stored);
  if (HEADER + stored * blockSize > file.size) throw new Error('This CISO file is cut short.');
  return new Blob(parts, { type: 'application/octet-stream' });
}

// The file an engine should get: CISO turned into an ISO Blob, anything else as it is.
export async function asIsoBlob(file) {
  return (await isCiso(file)) ? cisoAsIsoBlob(file) : file;
}
