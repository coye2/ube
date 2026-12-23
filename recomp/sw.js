// Offline cache for the app shell.
const CACHE = 'gc-recomp-v26';
const FILES = ['./', 'index.html', 'worker.js', 'manifest.webmanifest',
  'src/wasm.js', 'src/ppc.js', 'src/recomp.js', 'src/runtime.js', 'src/disc.js', 'src/hw.js', 'src/boot.js', 'src/fpu.js', 'src/recomp-fpu.js', 'lab-worker.js', 'thread-worker.js', 'src/threads.js', 'src/gx.js', 'src/export.js', 'src/gx-raster.js', 'src/gx-gl.js', 'src/audio.js', 'gpu-worker.js', 'test/suite.js', 'test/asm.js', 'test/threads-prog.js'];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES))));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))));
self.addEventListener('fetch', (e) => e.respondWith(fetch(e.request).then((r) => { const c = r.clone(); caches.open(CACHE).then((k) => k.put(e.request, c)); return r; }).catch(() => caches.match(e.request))));
