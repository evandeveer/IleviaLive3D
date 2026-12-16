// Service worker : lancement rapide de l'application installée.
// - bibliothèques (/vendor/) et icônes : gardées en cache (elles ne changent qu'aux mises à jour du site) ;
// - pages, scripts et styles : réseau d'abord (toujours la dernière version), cache si le réseau est absent ;
// - données (/api/) et services externes : jamais mis en cache (toujours en direct).
const CACHE = 'ilevia-v4';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith('/vendor/') || url.pathname.startsWith('/icons/')) {
    e.respondWith(caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) cache.put(e.request, res.clone());
      return res;
    }));
    return;
  }
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) caches.open(CACHE).then((cache) => cache.put(e.request, res.clone()));
    return res;
  }).catch(() => caches.match(e.request)));
});
