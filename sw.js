const CACHE_NAME = 'sii-lab-m5-v11';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './sw.js',
  './src/css/theme_v5.css',
  './src/css/mobile_v5.css',
  './src/js/main.js',
  './src/js/mobile.js',
  './src/js/state.js',
  './src/js/gl/shaders.js',
  './src/js/gl/gpu-engine.js',
  './src/js/engine/curve.js',
  './src/js/engine/lut-cube.js',
  './src/js/engine/colormatch.js',
  './src/js/engine/recipes.js',
  './src/js/engine/exif.js',
  './src/js/engine/watermark.js',
  './src/js/engine/zip.js',
  './src/js/engine/exporter.js',
  './src/js/engine/cull-manager.js',
  './src/js/engine/proxy-manager.js',
  './src/js/workers/cull-worker.js',
  './assets/watermarks/clean_wm_white.png',
  './assets/watermarks/clean_wm_white_simple.png',
  './assets/watermarks/clean_wm_black.png',
  './assets/watermarks/clean_wm_black_simple.png',
  './assets/icons/apple-touch-icon.png',
  './assets/icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/__')) return;

  // Network-first for HTML/CSS/JS so updates apply immediately while staying 100% offline-capable
  const isCode =
    req.mode === 'navigate' ||
    url.pathname.endsWith('.html') ||
    url.pathname.endsWith('.css') ||
    url.pathname.endsWith('.js');

  if (isCode) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  // Cache-first for static image/watermark assets
  event.respondWith(
    caches.match(req).then((cached) =>
      cached ||
      fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return res;
      })
    )
  );
});
