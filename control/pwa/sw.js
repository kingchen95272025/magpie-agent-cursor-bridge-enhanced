// PWA service worker for the remote control page.
//
// Chromium-based browsers (Chrome, Edge, Xiaomi Browser, ...) only offer
// "安装网页应用 / Install app" when the page registers a service worker with
// a fetch handler. This worker never intercepts API traffic or caches live
// data or credentials: only page navigations pass through it, network-first,
// with the static page shell kept as an offline fallback. The shell contains
// no secrets or session state (the login gate runs in page script).
const SHELL_CACHE = 'remote-shell-v2';
const SHELL_KEY = '/';

// 系统通知点击（页内提醒 + 系统通知，⑦-8）：聚焦已有窗口并跳到对应会话，否则新开窗口。
self.addEventListener('notificationclick', (event) => {
  const data = event.notification && event.notification.data ? event.notification.data : {};
  const rawUrl = typeof data.url === 'string' && data.url ? data.url : '/';
  let targetUrl = '/';
  try { targetUrl = new URL(rawUrl, self.location.origin).toString(); } catch { targetUrl = `${self.location.origin}/`; }
  event.notification.close();
  event.waitUntil((async () => {
    try {
      const clientList = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
      for (const client of clientList || []) {
        if (!client || !client.url) continue;
        let clientUrl;
        try { clientUrl = new URL(client.url); } catch { continue; }
        if (clientUrl.origin !== self.location.origin) continue;
        try {
          if (typeof client.navigate === 'function') await client.navigate(targetUrl);
          if (typeof client.focus === 'function') await client.focus();
          return;
        } catch { /* try the next client */ }
      }
      const opened = await self.clients.openWindow(targetUrl);
      if (opened && typeof opened.focus === 'function') await opened.focus();
    } catch { /* notification click is best effort */ }
  })());
});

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
