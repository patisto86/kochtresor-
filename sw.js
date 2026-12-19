const CACHE_NAME = 'kochtresor-v60';
const ASSETS = [
  './',
  './index.html',
  './styles.css?v=60',
  './app.js?v=60',
  './manifest.json',
  './icon.svg'
];

// Ausfallsichere Anzeige von System-Benachrichtigungen (funktioniert auf Android Chrome/Samsung & iOS Home-Screen PWA!)
async function safeShowSwNotification(title, opts = {}) {
  const safeTitle = title || '🍲 KochTresor Haushalt';
  try {
    await self.registration.showNotification(safeTitle, {
      icon: './icon.svg',
      badge: './icon.svg',
      ...opts
    });
  } catch (_) {
    try {
      await self.registration.showNotification(safeTitle, {
        body: opts.body || 'Neue Abstimmung oder neues Rezept im Haushalt!',
        tag: opts.tag || 'kt-push-' + Date.now(),
        data: opts.data || {}
      });
    } catch (_2) {}
  }
}

// Hilfsfunktionen für IndexedDB im Service Worker (funktioniert auch bei geschlossener App!)
function openSwIdb() {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open('KochTresorDB', 1);
      req.onupgradeneeded = (e) => {
        const database = e.target.result;
        if (!database.objectStoreNames.contains('recipes')) database.createObjectStore('recipes', { keyPath: 'id' });
        if (!database.objectStoreNames.contains('videos')) database.createObjectStore('videos', { keyPath: 'recipeId' });
        if (!database.objectStoreNames.contains('meta')) database.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = (e) => resolve(e.target.result);
      req.onerror = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
}

async function swIdbGetMeta(key) {
  const database = await openSwIdb();
  if (!database) return null;
  return new Promise((resolve) => {
    try {
      const tx = database.transaction('meta', 'readonly');
      const req = tx.objectStore('meta').get(key);
      req.onsuccess = () => resolve(req.result ? req.result.value : null);
      req.onerror = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
}

async function swIdbPutMeta(key, value) {
  const database = await openSwIdb();
  if (!database) return;
  return new Promise((resolve) => {
    try {
      const tx = database.transaction('meta', 'readwrite');
      tx.objectStore('meta').put({ key, value });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch (_) {
      resolve();
    }
  });
}

async function markEventSeenInSw(eventId) {
  if (!eventId) return;
  const seen = (await swIdbGetMeta('swSeenEventIds')) || [];
  if (!seen.includes(eventId)) {
    const next = [...seen, eventId].slice(-120);
    await swIdbPutMeta('swSeenEventIds', next);
  }
}

// Prüft im Hintergrund (Periodic Background Sync / Push ohne Payload) direkt in Supabase auf neue Familien-Ereignisse
async function checkSupabaseHouseholdEventsInBackground() {
  try {
    const cfg = await swIdbGetMeta('swSyncConfig');
    if (!cfg || !cfg.notificationsEnabled || !cfg.sbUrl || !cfg.sbKey || !cfg.code || !cfg.secret) return;

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      apikey: cfg.sbKey
    };
    if (String(cfg.sbKey).startsWith('eyJ')) {
      headers.Authorization = `Bearer ${cfg.sbKey}`;
    }

    const res = await fetch(`${cfg.sbUrl}/rest/v1/rpc/kt_get_household`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ p_code: cfg.code, p_secret: cfg.secret }),
      cache: 'no-store'
    });
    if (!res.ok) return;
    const remote = await res.json();
    const events = Array.isArray(remote?.householdEvents) ? remote.householdEvents : [];
    if (events.length === 0) return;

    const seen = (await swIdbGetMeta('swSeenEventIds')) || [];
    const seenSet = new Set(seen);
    let updatedSeen = false;

    for (const ev of events) {
      if (!ev || !ev.id || seenSet.has(ev.id)) continue;
      seenSet.add(ev.id);
      updatedSeen = true;
      // Nur eigene Aktionen auf exakt demselben physischen Gerät überspringen (niemals nach Namen filtern, falls zwei Handys denselben Namen nutzen!)
      if (cfg.deviceId && ev.deviceId && ev.deviceId === cfg.deviceId) {
        continue;
      }
      // Nur frische Ereignisse der letzten 48 Stunden anzeigen
      if (ev.ts && Date.now() - ev.ts > 48 * 3600 * 1000) continue;

      await safeShowSwNotification(ev.title || '🍲 KochTresor Haushalt', {
        body: ev.body || 'Neues Rezept oder neue Abstimmung im Haushalt!',
        tag: ev.id,
        renotify: true,
        silent: false,
        vibrate: [240, 100, 240, 100, 240],
        data: {
          recipeId: ev.recipeId || '',
          targetTab: ev.targetTab || 'planner'
        }
      });
    }

    if (updatedSeen) {
      await swIdbPutMeta('swSeenEventIds', Array.from(seenSet).slice(-120));
    }
  } catch (_) {}
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(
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
  if (event.data && event.data.type === 'CHECK_HOUSEHOLD_EVENTS') {
    event.waitUntil(checkSupabaseHouseholdEventsInBackground());
  }
});

// Echter Web-Push (weckt das Handy auch bei komplett geschlossener App sofort auf!)
self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let payload = null;
      try {
        if (event.data) {
          payload = event.data.json();
        }
      } catch (_) {
        try {
          const txt = event.data ? event.data.text() : '';
          if (txt) payload = { title: '🍲 KochTresor Haushalt', body: txt };
        } catch (_2) {}
      }

      if (payload && (payload.title || payload.body)) {
        if (payload.id) {
          await markEventSeenInSw(payload.id);
        }
        await safeShowSwNotification(payload.title || '🍲 KochTresor Haushalt', {
          body: payload.body || 'Es gibt Neuigkeiten in eurem Familien-Kochbuch!',
          tag: payload.id || 'kt-push-' + Date.now(),
          renotify: true,
          silent: false,
          vibrate: [240, 100, 240, 100, 240],
          data: {
            recipeId: payload.recipeId || '',
            targetTab: payload.targetTab || 'planner'
          }
        });
      } else {
        await checkSupabaseHouseholdEventsInBackground();
      }
    })()
  );
});

// Hintergrund-Synchronisation (Android PWA Periodic Sync & One-Shot Sync bei geschlossener App)
self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'kt-household-bg-check') {
    event.waitUntil(checkSupabaseHouseholdEventsInBackground());
  }
});

self.addEventListener('sync', (event) => {
  if (event.tag === 'kt-household-check') {
    event.waitUntil(checkSupabaseHouseholdEventsInBackground());
  }
});

// Tipp auf die Push-Benachrichtigung öffnet direkt das neue Rezept oder die Wochen-Abstimmung!
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetTab = data.targetTab || 'recipes';
  const recipeId = data.recipeId || '';
  const deepLinkHash = `#notifyTab=${encodeURIComponent(targetTab)}${recipeId ? `&notifyRecipe=${encodeURIComponent(recipeId)}` : ''}`;

  event.waitUntil(
    (async () => {
      const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of allClients) {
        if (client && 'focus' in client) {
          await client.focus();
          client.postMessage({
            type: 'OPEN_FROM_NOTIFICATION',
            targetTab,
            recipeId
          });
          return;
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(`./index.html${deepLinkHash}`);
      }
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
      } catch (_) {}
      await self.clients.claim();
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

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);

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
