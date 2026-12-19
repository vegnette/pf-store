/* PF Store service worker: офлайн-оболочка + свежие файлы при сети */
const CACHE_NAME = 'pf-store-v46';

const PRECACHE = [
  './',
  './index.html',
  './style.css?v=46',
  './script.js?v=46',
  './products.json',
  './manifest.webmanifest',
  './images/favicon.png',
  './images/icon-192.png',
  './images/icon-512.png',
  './images/no-photo.svg'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => Promise.allSettled(
        PRECACHE.map(url => cache.add(new Request(new URL(url, self.location.href).href, { cache: 'reload' })))
      ))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    const hadOldCache = keys.some(key => key !== CACHE_NAME);

    await Promise.all(
      keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
    );
    await self.clients.claim();

    // После обновления перезагружаем уже открытые вкладки/окно Telegram:
    // старый script.js не умеет сам обновиться, а свежий HTML со ссылками ?v=
    // подтянет актуальные стили и код с первого же показа.
    if (hadOldCache) {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      await Promise.all(clients.map(client => {
        try {
          return client.navigate(client.url).catch(() => null);
        } catch (error) {
          return null;
        }
      }));
    }
  })());
});

// Сначала пробуем сеть с проверкой свежести (no-cache обходит HTTP-кеш
// GitHub Pages, который иначе может 10 минут отдавать старый script.js).
// Без сети достаём последнюю сохранённую копию из Cache Storage.
async function networkFirst(request, fallbackUrl) {
  const cache = await caches.open(CACHE_NAME);

  try {
    const response = await fetch(request, { cache: 'no-cache' });
    if (response && response.ok) cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(request);
    if (cached) return cached;
    if (fallbackUrl) {
      const fallback = await cache.match(fallbackUrl);
      if (fallback) return fallback;
      const fallbackNoQuery = await cache.match(fallbackUrl.split('?')[0]);
      if (fallbackNoQuery) return fallbackNoQuery;
    }
    return new Response('Нет соединения. Откройте PF Store снова, когда появится интернет.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (response && response.ok) cache.put(request, response.clone());
    return response;
  } catch (error) {
    return new Response('', { status: 504 });
  }
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request, './index.html'));
    return;
  }

  if (['image', 'font'].includes(request.destination)) {
    event.respondWith(cacheFirst(request));
    return;
  }

  const isStaticAsset = ['script', 'style'].includes(request.destination)
    || /\.(json|webmanifest)$/i.test(url.pathname);

  if (isStaticAsset) {
    event.respondWith(networkFirst(request));
    return;
  }

  event.respondWith(networkFirst(request));
});
