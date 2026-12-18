// Adds a game file to Ube's library: copies it (or unpacks a .7z) into this phone's private storage with the import
// worker, reads its game ID, and records it. Shared by the home screen and the library page. No UI here: callers
// show progress from the callbacks.
import * as S from './store.js';
import { readGameId } from './game-profiles.js';

export async function importGame(file, { onStage = () => {}, onProgress = () => {}, signal } = {}) {
  if (!S.isAccepted(file.name)) {
    throw new Error(`Ube can’t open “.${S.extOf(file.name) || '?'}” files. Use .iso, .gcm, .ciso, .gcz, .rvz, .wia, .wbfs or .7z.`);
  }
  if (!S.opfsAvailable() || typeof Worker === 'undefined') throw new Error('This browser can’t keep games. Update iOS, or open Ube in Safari.');
  const { used, quota } = await S.storageInfo();
  if (quota && file.size > quota - used) {
    throw new Error(`Not enough room: this needs about ${S.formatBytes(file.size)}, and ${S.formatBytes(Math.max(0, quota - used))} is free for Ube.`);
  }
  S.askPersistent();
  const id = `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const is7z = S.extOf(file.name) === '7z';
  onStage(is7z ? 'Opening the archive…' : 'Copying to Ube…');
  const worker = new Worker(new URL('./import-worker.js', import.meta.url), { type: 'module' });
  return new Promise((resolve, reject) => {
    let target = null;
    const fail = async (message) => {
      worker.terminate();
      if (target) { try { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('games'); await d.removeEntry(target); } catch { /* nothing written */ } }
      reject(new Error(message));
    };
    signal?.addEventListener('abort', () => fail('Cancelled'));
    worker.onerror = (e) => fail(`Couldn’t add the game: ${e.message || 'the import stopped'}`);
    worker.onmessage = async ({ data }) => {
      if (data.type === 'stage') onStage(data.text);
      else if (data.type === 'progress') onProgress(data.done, data.total);
      else if (data.type === 'error') fail(data.message);
      else if (data.type === 'done') {
        worker.terminate();
        target = data.target;
        const game = { id, file: data.target, ext: data.ext, size: data.size, title: S.titleFromName(is7z ? data.inner : file.name), added: Date.now(), lastPlayed: 0, playMs: 0, fromArchive: is7z ? file.name : '' };
        try { game.gameId = await readGameId(await S.gameFile(game)); } catch { game.gameId = null; }
        game.key = game.gameId || id;
        S.putGame(game);
        resolve(game);
      }
    };
    worker.postMessage({ file, targetBase: id });
  });
}
