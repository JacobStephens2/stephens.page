/** Offline support for stephens.page. */
const VERSION = 'v3';
const PAGES = 'pages-' + VERSION;
const ASSETS = 'assets-' + VERSION;
const OFFLINE_PAGE = '/offline.html';

const cachePolicy = {
  pages: {
    bucket: PAGES,
    networkFirst: true,
    precache: ['/', OFFLINE_PAGE, '/card/', '/card/qr/'],
    matchOptions: { ignoreSearch: true },
    fallback: OFFLINE_PAGE,
  },
  theme: {
    bucket: ASSETS,
    networkFirst: true,
    precache: ['/theme.css', '/theme.js'],
  },
  assets: {
    bucket: ASSETS,
    networkFirst: false,
    precache: [
      '/card/qr/card-qr.png',
      '/card/jacob-stephens-avatar.jpg',
      '/card/jacob-stephens.vcf',
      '/manifest.webmanifest',
      '/app-icons/apple-touch-icon.png',
      '/app-icons/icon-192.png',
      '/app-icons/icon-512.png',
      '/app-icons/icon-maskable-512.png',
      '/bee-favicon.png',
      '/fonts/source-sans-3-latin.woff2',
      '/fonts/source-serif-4-latin.woff2',
    ],
  },
};

function policyFor(pathname, mode) {
  if (cachePolicy.theme.precache.includes(pathname)) return cachePolicy.theme;
  if (cachePolicy.assets.precache.includes(pathname)) return cachePolicy.assets;
  if (mode === 'navigate') return cachePolicy.pages;
  if (/\.(?:css|js|woff2|png|jpe?g|svg|webp|gif|ico)$/i.test(pathname)) return cachePolicy.assets;
}

function fetchFresh(request) {
  return fetch(request, { cache: 'no-cache' });
}

async function precache({ bucket, precache: urls }) {
  const cache = await caches.open(bucket);
  await Promise.all(urls.map(async (url) => {
    const response = await fetchFresh(url);
    if (!response.ok) throw new Error('Precache failed for ' + url);
    await cache.put(url, response);
  }));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all(Object.values(cachePolicy).map(precache)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => {
      return /^(?:pages|assets)-v\d+$/.test(key) && key !== PAGES && key !== ASSETS;
    }).map((key) => caches.delete(key)))).then(() => self.clients.claim())
  );
});

async function readCached(bucket, request, policy) {
  try {
    const cache = await bucket;
    if (!cache) return;
    let hit = await cache.match(request);
    if (!hit && policy.matchOptions) hit = await cache.match(request, policy.matchOptions);
    return hit || (policy.fallback && await cache.match(policy.fallback));
  } catch {
    // Cache reads are best effort during fetch.
  }
}

function refresh(request, bucket, afterCacheRead) {
  const response = Promise.resolve(afterCacheRead).then(() => fetchFresh(request));
  const write = response.then(async (fresh) => {
    if (!fresh.ok) return;
    const copy = fresh.clone();
    const cache = await bucket;
    if (cache) await cache.put(request, copy);
  }).catch(() => {
    // Storage failures cannot change the selected response.
  });
  return { response, write };
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (/^\/private(?:\/|$)/.test(url.pathname) || /\.php(?:\/|$)/i.test(url.pathname)) return;

  const policy = policyFor(url.pathname, request.mode);
  if (!policy) return;

  const bucket = caches.open(policy.bucket).catch(() => undefined);
  const cached = policy.networkFirst ? undefined : readCached(bucket, request, policy);
  const { response, write } = refresh(request, bucket, cached);
  event.waitUntil(write);
  if (policy.networkFirst) {
    event.respondWith(response.catch(async (error) => {
      const hit = await readCached(bucket, request, policy);
      if (hit) return hit;
      throw error;
    }));
  } else {
    event.respondWith(cached.then((hit) => hit || response));
  }
});
