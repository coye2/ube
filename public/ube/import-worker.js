// Adds a game to Ube's private storage (OPFS) without ever holding the whole disc in memory: discs are copied in
// 8 MB pieces, and .7z archives are unpacked by 7-Zip (WebAssembly) straight into the file as it decompresses.
import { DISC_EXTS, extOf } from './store.js';

const CHUNK = 8 * 1024 * 1024;
const post = (m) => self.postMessage(m);

async function openTarget(name) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('games', { create: true });
  const handle = await dir.getFileHandle(name, { create: true });
  const access = await handle.createSyncAccessHandle();
  access.truncate(0);
  return access;
}

async function copy(file, target) {
  const out = await openTarget(target);
  try {
    let at = 0;
    while (at < file.size) {
      const buf = new Uint8Array(await file.slice(at, at + CHUNK).arrayBuffer());
      out.write(buf, { at });
      at += buf.length;
      post({ type: 'progress', done: at, total: file.size });
    }
    out.flush();
    return { size: at, ext: extOf(file.name), inner: file.name };
  } finally { out.close(); }
}

async function unpack7z(file, targetBase) {
  post({ type: 'stage', text: 'Opening the archive…' });
  const { default: SevenZip } = await import('./7z/7zz.es6.js');
  let listing = '';
  const sz = await SevenZip({ print: (l) => { listing += `${l}\n`; }, printErr: () => {} });
  sz.FS.mkdir('/in');
  sz.FS.mount(sz.FS.filesystems.WORKERFS, { files: [file] }, '/in');
  const src = `/in/${file.name}`;
  sz.callMain(['l', '-slt', '-ba', '-bsp0', src]);
  const entries = [...listing.matchAll(/Path = (.+)\nSize = (\d+)/g)].map((m) => ({ path: m[1], size: Number(m[2]) }));
  if (/Encrypted = \+/.test(listing)) throw new Error('This archive has a password. Unpack it first, then add the game.');
  const discs = entries.filter((e) => DISC_EXTS.includes(extOf(e.path))).sort((a, b) => b.size - a.size);
  if (!discs.length) {
    throw new Error(entries.length
      ? `No GameCube disc inside. It has: ${entries.slice(0, 4).map((e) => e.path.split('/').pop()).join(', ')}${entries.length > 4 ? '…' : ''}`
      : 'Couldn’t read this archive. It may be damaged or not a .7z file.');
  }
  const pick = discs[0];
  const ext = extOf(pick.path);
  const target = `${targetBase}.${ext}`;
  const out = await openTarget(target);
  let at = 0, lastPost = 0;
  const stdout = sz.FS.getStream(1);
  stdout.stream_ops = {
    ...stdout.stream_ops,
    write: (_s, buf, off, len) => {
      out.write(buf.subarray(off, off + len), { at });
      at += len;
      if (at - lastPost > CHUNK || at === pick.size) { lastPost = at; post({ type: 'progress', done: at, total: pick.size }); }
      return len;
    },
  };
  post({ type: 'stage', text: `Unpacking ${pick.path.split('/').pop()}…` });
  let rc;
  try { rc = sz.callMain(['e', '-bsp0', '-bso0', src, '-so', pick.path]); } finally { out.flush(); out.close(); }
  if (rc !== 0 || at !== pick.size) throw new Error(`Unpacking stopped early (${Math.round((at / pick.size) * 100)}%). The archive may be damaged.`);
  return { size: at, ext, inner: pick.path.split('/').pop(), target };
}

self.onmessage = async ({ data }) => {
  const { file, targetBase } = data;
  try {
    if (extOf(file.name) === '7z') {
      post({ type: 'done', ...(await unpack7z(file, targetBase)) });
    } else {
      const ext = extOf(file.name);
      const target = `${targetBase}.${ext}`;
      post({ type: 'stage', text: 'Copying to Ube…' });
      post({ type: 'done', target, ...(await copy(file, target)) });
    }
  } catch (error) {
    post({ type: 'error', message: error?.message || String(error) });
  }
};
