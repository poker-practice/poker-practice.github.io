// The app's service worker (dist/sw.js, written by the build from this
// template; see vite.config.ts). On while offline mode is on (Settings), so
// the app opens without a connection. The bots' data isn't
// here: the bot worker keeps it in OPFS.
//
// - Install: cache this version's files all at once (addAll fails as a whole).
// - Activate: keep this version's cache and the one before (a page still
//   open on the old version can load its remaining files), drop the rest.
// - Pages: the network first (3 s), else the cached app.
// - Other same-site files: the cache first. Other sites: left alone.
// Lookups ignore Vary: the cached files are this version's, and a server's
// Vary (vite preview's Origin, say) would miss a module script's request.
const VERSION = __VERSION__;
const ASSETS = __ASSETS__;
const CACHE = `app-${VERSION}`;
const META = 'app-meta';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const meta = await caches.open(META);
      const last = await meta.match('/__version');
      const previous = last ? await last.text() : null;
      if (previous !== VERSION) await meta.put('/__version', new Response(VERSION));
      const keep = new Set([CACHE, META, previous === VERSION ? null : `app-${previous}`]);
      for (const name of await caches.keys()) {
        if (name.startsWith('app-') && !keep.has(name)) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

function timeout(ms) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms));
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const r = await Promise.race([fetch(req), timeout(3000)]);
          if (r.ok) return r;
          throw new Error(`HTTP ${r.status}`);
        } catch {
          const cached = await caches.match('/', { cacheName: CACHE, ignoreVary: true });
          if (cached) return cached;
          return fetch(req);
        }
      })(),
    );
    return;
  }
  event.respondWith(caches.match(req, { ignoreVary: true }).then((hit) => hit ?? fetch(req)));
});
