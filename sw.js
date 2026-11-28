const CACHE_NAME = 'kochtresor-v49';
const ASSETS = [
  './',
  './index.html',
  './styles.css?v=49',
  './app.js?v=49',
  './manifest.json',
  './icon.svg'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(
        // cache: 'reload' umgeht den 10-Minuten-HTTP-Cache von GitHub Pages garantiert!
        ASSETS.map((url) =>
          fetch(new Request(url, { cache: 'reload' })).then((resp) => {
            if (resp && resp.status === 200) {
              return cache.put(url, resp);
            }
          })
        )
      )
    ).catch(() => {})
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
      } catch (_) {}
      await self.clients.claim();
      // Aktualisiere bereits geöffnete App-Fenster (auch ältere v45-v48 Stände) sofort auf die neue Version!
      try {
        const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        await Promise.allSettled(
          windowClients.map((client) => {
            if (client && typeof client.navigate === 'function' && client.url) {
              return client.navigate(client.url);
            }
          })
        );
      } catch (_) {}
    })()
  );
});

// Netzwerk-First mit cache: 'no-cache' (Revalidierung gegen GitHub Pages!) + Offline-Fallback:
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);

  // Externe API-Aufrufe (Supabase, Groq, Gemini, KaufDA, Jina) niemals über den Service Worker abfangen
  if (reqUrl.origin !== self.location.origin || reqUrl.pathname.startsWith('/api/')) {
    return;
  }

  const isAppCodeOrHtml =
    event.request.mode === 'navigate' ||
    /\.(html|js|css)(\?|$)/i.test(reqUrl.pathname) ||
    reqUrl.pathname.endsWith('/');

  const networkReq = isAppCodeOrHtml
    ? new Request(event.request, { cache: 'no-cache' })
    : event.request;

  event.respondWith(
    fetch(networkReq)
      .then(async (networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && event.request.url.startsWith(self.location.origin)) {
          const clone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
          return networkResponse;
        }
        if (!networkResponse || networkResponse.status >= 400) {
          const cachedExact = await caches.match(event.request, { ignoreSearch: true });
          if (cachedExact) return cachedExact;
          if (event.request.mode === 'navigate' || (event.request.headers.get('accept') || '').includes('text/html')) {
            const cachedIndex = (await caches.match('./index.html')) || (await caches.match('./'));
            if (cachedIndex) return cachedIndex;
          }
        }
        return networkResponse;
      })
      .catch(async () => {
        const cachedExact = await caches.match(event.request, { ignoreSearch: true });
        if (cachedExact) return cachedExact;
        if (event.request.mode === 'navigate' || (event.request.headers.get('accept') || '').includes('text/html')) {
          return (await caches.match('./index.html')) || (await caches.match('./'));
        }
        return new Response('', { status: 504, statusText: 'Offline' });
      })
  );
});
