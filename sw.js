// Offline support: the app's own files are fetched from the network (revalidated, so every file comes
// from the same version) and a copy is kept; without a connection the copy is used instead.
// Photos are never cached or sent anywhere: only the app's own static files go through here.
const CACHE = 'es70-toolkit-v2';
const FILES = [
  './', 'index.html', 'style.css', 'font.js',
  'js/exif.js', 'js/stamp.js', 'js/adjust.js', 'js/app.js', 'vendor/jszip.min.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // only the app's own files: anything else goes straight to the network, untouched and uncached
  const scope = new URL(self.registration.scope);
  const rel = url.pathname.startsWith(scope.pathname) ? url.pathname.slice(scope.pathname.length) : null;
  if (rel === null || !FILES.includes(rel === '' ? './' : rel)) return;
  e.respondWith(caches.open(CACHE).then(async (cache) => {
    try {
      const res = await fetch(req, { cache: 'no-cache' });
      if (res.ok && res.type === 'basic') e.waitUntil(cache.put(req, res.clone()));
      return res;
    } catch (err) {
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached) return cached;
      throw err;
    }
  }));
});
