// PWA service worker for the remote control page.
//
// Chromium-based browsers (Chrome, Edge, Xiaomi Browser, ...) only offer
// "安装网页应用 / Install app" when the page registers a service worker with
// a fetch handler. This worker never intercepts API traffic or caches live
// data or credentials: only page navigations pass through it, network-first,
// with the static page shell kept as an offline fallback. The shell contains
// no secrets or session state (the login gate runs in page script).
const SHELL_CACHE = 'remote-shell-v1';
const SHELL_KEY = '/';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key.startsWith('remote-shell-') && key !== SHELL_CACHE)
          .map((key) => caches.delete(key))
      );
    } catch { /* cache storage unavailable: keep activating */ }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.mode !== 'navigate') return;
  let url;
  try { url = new URL(request.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    try {
      const response = await fetch(request);
      if (response && response.ok) {
        try {
          const cache = await caches.open(SHELL_CACHE);
          await cache.put(SHELL_KEY, response.clone());
        } catch { /* caching is best-effort */ }
      }
      return response;
    } catch (error) {
      try {
        const cached = await caches.match(SHELL_KEY);
        if (cached) return cached;
      } catch { /* fall through */ }
      throw error;
    }
  })());
});
