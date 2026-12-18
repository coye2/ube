// Ube's service worker: opens instantly and works offline. The app shell is cached on install; the emulator engine
// (about 16 MB) is cached the first time a game starts, so you can play on a plane after one online launch.
const SHELL = 'ube-shell-v20';
// Remenby31/wasm-dolphin's region cache: it answers only /__salon-aot/ requests, from its own salon-aot-v1-* caches.
importScripts('src/aot-sw.js');
const ENGINE = 'ube-engine-remenby-aff2fd5-ube2-home3';
const SHELL_FILES = ['./', 'library', 'play', 'manifest.webmanifest', 'LICENSE',
  'ube/styles.css', 'ube/store.js', 'ube/ui.js', 'ube/library.js', 'ube/library-profile.js', 'ube/play.js', 'ube/controls.js', 'ube/import-worker.js', 'ube/logger.js', 'ube/game-profiles.js', 'ube/ciso-blob.js', 'ube/importer.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-1024.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png', 'icons/mark.png', 'icons/favicon-32.png', 'icons/favicon-16.png', 'favicon.ico'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== ENGINE && !k.startsWith('salon-aot-')).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

const isEngine = (path) => /\/(src|cores|provenance)\/|\/ube\/7z\/|\/(web|audio)\//.test(path);
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.includes('/__salon-aot/')) return; // answered by aot-sw.js
  if (req.headers.has('range')) return; // byte ranges go straight to the network
  if (isEngine(url.pathname)) {
    // The engine only changes with a new Ube release (new cache name), so cache first.
    e.respondWith(caches.open(ENGINE).then(async (c) => (await c.match(req)) || fetch(req).then((r) => { if (r.ok) c.put(req, r.clone()); return r; })));
    return;
  }
  // The app: network first so updates arrive, the cached copy when offline.
  e.respondWith(fetch(req).then((r) => {
    if (r.ok) caches.open(SHELL).then((c) => c.put(req, r.clone()));
    return r;
  }).catch(async () => (await caches.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' ? caches.match('./') : Response.error())));
});
