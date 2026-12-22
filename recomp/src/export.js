// One-time export of the game's code files (not the whole disc) to the owner's private D1 storage,
// for building the Wind Waker decompilation / PC port in Claude's cloud workspace.
// Sends sys/main.dol, files/RELS.arc and files/rels/*.rel in base64 chunks to POST /__recomp/file.
import { extractDol } from './disc.js';

const CHUNK = 768 * 1024;

export function listFst(fst) {
  const dv = new DataView(fst.buffer, fst.byteOffset, fst.byteLength);
  const n = dv.getUint32(8), strs = n * 12, out = [];
  const name = (o) => { let s = ''; for (let i = strs + o; fst[i]; i++) s += String.fromCharCode(fst[i]); return s; };
  const walk = (start, end, dir) => {
    for (let i = start; i < end;) {
      const w0 = dv.getUint32(i * 12), a = dv.getUint32(i * 12 + 4), b = dv.getUint32(i * 12 + 8), nm = dir + name(w0 & 0xffffff);
      if (w0 >>> 24) { walk(i + 1, b, nm + '/'); i = b; } else { out.push({ path: nm, offset: a, size: b }); i++; }
    }
  };
  walk(1, n, '');
  return out;
}

const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
async function sha1(u8) { return [...new Uint8Array(await crypto.subtle.digest('SHA-1', u8))].map((x) => x.toString(16).padStart(2, '0')).join(''); }

// Upload one named file in base64 chunks to the private endpoint.
export async function uploadFile(game, name, bytes, { endpoint = '/__recomp/file', fetchFn = fetch, onChunk = () => {} } = {}) {
  const parts = Math.max(1, Math.ceil(bytes.length / CHUNK)), hash = await sha1(bytes);
  for (let p = 0; p < parts; p++) {
    const chunk = bytes.subarray(p * CHUNK, (p + 1) * CHUNK);
    const body = JSON.stringify({ game, name, part: p, parts, size: bytes.length, sha1: hash, data: b64(chunk) });
    let ok = false, err = '';
    for (let tries = 0; tries < 3 && !ok; tries++) {
      try { const r = await fetchFn(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body }); ok = r.ok; if (!ok) err = `${r.status} ${await r.text()}`; }
      catch (e) { err = String(e.message || e); }
    }
    if (!ok) throw new Error(`Upload of ${name} part ${p + 1}/${parts} failed: ${err}`);
    onChunk(chunk.length);
  }
  return hash;
}

// file: the saved disc image (File/Blob). post(status) for progress. Returns a summary.
export async function exportCode(file, { endpoint = '/__recomp/file', post = () => {}, fetchFn = fetch } = {}) {
  const readSlice = async (a, b) => new Uint8Array(await file.slice(a, b).arrayBuffer());
  const { id, dol, disc, header } = await extractDol(readSlice, file.size);
  if (!disc) throw new Error('Need a disc image, not a bare .dol');
  const hv = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const fstOff = hv.getUint32(0x424), fstSize = hv.getUint32(0x428);
  const fst = await disc.read(fstOff, fstOff + fstSize);
  const wanted = listFst(fst).filter((f) => f.path === 'RELS.arc' || /^rels\/[^/]+\.rel$/i.test(f.path));
  const files = [{ name: 'sys/main.dol', bytes: dol }];
  for (const f of wanted) files.push({ name: 'files/' + f.path, bytes: await disc.read(f.offset, f.offset + f.size) });
  const total = files.reduce((s, f) => s + f.bytes.length, 0);
  let sent = 0;
  const summary = [];
  for (const f of files) {
    const parts = Math.max(1, Math.ceil(f.bytes.length / CHUNK)), hash = await sha1(f.bytes);
    for (let p = 0; p < parts; p++) {
      const chunk = f.bytes.subarray(p * CHUNK, (p + 1) * CHUNK);
      const body = JSON.stringify({ game: id, name: f.name, part: p, parts, size: f.bytes.length, sha1: hash, data: b64(chunk) });
      let ok = false, err = '';
      for (let tries = 0; tries < 3 && !ok; tries++) {
        try { const r = await fetchFn(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body }); ok = r.ok; if (!ok) err = `${r.status} ${await r.text()}`; }
        catch (e) { err = String(e.message || e); }
      }
      if (!ok) throw new Error(`Upload of ${f.name} part ${p + 1}/${parts} failed: ${err}`);
      sent += chunk.length;
      post(`Sending the game's code files to your private storage… ${Math.round((100 * sent) / total)}%`);
    }
    summary.push(`${f.name} ${f.bytes.length} ${hash}`);
  }
  return { game: id, files: files.length, bytes: total, summary };
}
