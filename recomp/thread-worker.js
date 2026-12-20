// One guest OS thread (see src/threads.js).
import { threadMain } from './src/threads.js';
import { openDiscSync } from './src/disc.js';
self.onmessage = ({ data }) => threadMain(data, (m) => self.postMessage(m), (file) => {
  const frs = new FileReaderSync();
  return openDiscSync((a, b) => new Uint8Array(frs.readAsArrayBuffer(file.slice(a, b))));
});
