const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const origin = 'https://stephens.page';
const workerSource = readFileSync(join(__dirname, '..', 'sw.js'), 'utf8');

function requestUrl(request) {
  return new URL(typeof request === 'string' ? request : request.url, origin);
}

function createWorker() {
  const handlers = new Map();
  const buckets = new Map();
  const networkCalls = [];
  const lifecycle = [];
  const worker = {
    network: request => new Response(requestUrl(request).pathname),
    beforeOpen: async () => {},
    beforePut: async () => {},
    beforeMatch: async () => {},
    beforeDelete: async () => {},
  };

  async function open(name) {
    await worker.beforeOpen(name);
    if (!buckets.has(name)) buckets.set(name, new Map());
    const entries = buckets.get(name);
    return {
      async match(request, { ignoreSearch = false } = {}) {
        const url = requestUrl(request);
        await worker.beforeMatch(name, url);
        if (!ignoreSearch) return entries.get(url.href)?.clone();
        for (const [key, response] of entries) {
          const cachedUrl = new URL(key);
          if (cachedUrl.origin === url.origin && cachedUrl.pathname === url.pathname) {
            return response.clone();
          }
        }
      },
      async put(request, response) {
        const url = requestUrl(request);
        await worker.beforePut(name, url);
        const copy = response.clone();
        await response.arrayBuffer();
        entries.set(url.href, copy);
      },
    };
  }

  runInNewContext(workerSource, {
    URL,
    async fetch(request, options) {
      networkCalls.push({ url: requestUrl(request).href, cache: options?.cache });
      return worker.network(request);
    },
    caches: {
      open,
      async keys() { return [...buckets.keys()]; },
      async delete(name) {
        await worker.beforeDelete(name);
        return buckets.delete(name);
      },
    },
    self: {
      location: { origin },
      addEventListener(type, handler) { handlers.set(type, handler); },
      async skipWaiting() { lifecycle.push('skipWaiting'); },
      clients: { async claim() { lifecycle.push('claim'); } },
    },
  }, { filename: 'sw.js' });

  function dispatch(type, request) {
    const lifetime = [];
    let response;
    let dispatching = true;
    handlers.get(type)({
      request,
      waitUntil(promise) {
        assert(dispatching, 'waitUntil must be registered during dispatch');
        lifetime.push(promise);
      },
      respondWith(promise) {
        assert(dispatching && !response, 'respondWith must be registered once during dispatch');
        response = promise;
      },
    });
    dispatching = false;
    return { response, lifetime: Promise.all(lifetime) };
  }

  return Object.assign(worker, {
    open,
    networkCalls,
    lifecycle,
    cacheNames: () => [...buckets.keys()].sort(),
    install: () => dispatch('install').lifetime,
    activate: () => dispatch('activate').lifetime,
    request(path, { mode = 'cors', method = 'GET' } = {}) {
      return dispatch('fetch', { url: new URL(path, origin).href, mode, method });
    },
  });
}

function offline() {
  throw new TypeError('network unavailable');
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

for (const scenario of [
  { name: 'page navigation', path: '/about', mode: 'navigate' },
  { name: 'theme refresh', path: '/theme.css' },
  { name: 'static miss', path: '/new-image.png' },
  { name: 'static hit', path: '/bee-favicon.png', cached: '/bee-favicon.png' },
]) {
  test(`a delayed ${scenario.name} write keeps the event alive after responding`, async () => {
    const worker = createWorker();
    await worker.install();
    const started = deferred();
    const finish = deferred();
    worker.beforePut = async () => {
      started.resolve();
      await finish.promise;
    };
    worker.network = () => new Response('refreshed');

    const request = worker.request(scenario.path, { mode: scenario.mode });
    let lifetimeComplete = false;
    const lifetime = request.lifetime.then(() => { lifetimeComplete = true; });
    try {
      const response = await request.response;
      assert.equal(await response.text(), scenario.cached || 'refreshed');
      await started.promise;
      assert.equal(lifetimeComplete, false, 'fetch lifetime ended before the cache write');
    } finally {
      finish.resolve();
      await lifetime;
    }

    worker.network = offline;
    const replay = worker.request(scenario.path, { mode: scenario.mode });
    assert.equal(await (await replay.response).text(), 'refreshed');
    await replay.lifetime;
  });
}

test('installation makes the public vCard available for both request modes', async () => {
  const worker = createWorker();
  await worker.install();
  worker.network = offline;

  for (const mode of ['cors', 'navigate']) {
    const request = worker.request('/card/jacob-stephens.vcf', { mode });
    assert(request.response, `worker should respond to the vCard in ${mode} mode`);
    assert.equal(await (await request.response).text(), '/card/jacob-stephens.vcf');
    await request.lifetime;
  }
});

test('install revalidates every precache URL and waits for the last write', async () => {
  const pages = ['/', '/offline.html', '/card/', '/card/qr/'];
  const assets = [
    '/card/qr/card-qr.png',
    '/card/jacob-stephens-avatar.jpg',
    '/card/jacob-stephens.vcf',
    '/theme.css',
    '/theme.js',
    '/bee-favicon.png',
    '/fonts/source-sans-3-latin.woff2',
    '/fonts/source-serif-4-latin.woff2',
  ];
  const worker = createWorker();
  const lastWrite = deferred();
  const finish = deferred();
  worker.beforePut = async (_name, url) => {
    if (url.pathname === '/card/qr/card-qr.png') {
      lastWrite.resolve();
      await finish.promise;
    }
  };

  const installing = worker.install();
  try {
    await lastWrite.promise;
    assert.deepEqual(worker.lifecycle, []);
  } finally {
    finish.resolve();
    await installing;
  }
  assert.deepEqual(worker.lifecycle, ['skipWaiting']);
  assert.deepEqual(worker.cacheNames(), ['assets-v3', 'pages-v3']);
  assert.deepEqual(
    worker.networkCalls.map(call => call.url).sort(),
    [...pages, ...assets].map(path => origin + path).sort()
  );
  assert(worker.networkCalls.every(call => call.cache === 'no-cache'));

  worker.network = offline;
  for (const [paths, mode] of [[pages, 'navigate'], [assets, 'cors']]) {
    for (const path of paths) {
      const request = worker.request(path, { mode });
      assert.equal(await (await request.response).text(), path);
      await request.lifetime;
    }
  }
});

for (const failure of ['network rejection', 'HTTP error', 'write rejection']) {
  test(`install rejects on required ${failure} without skipping waiting`, async () => {
    const worker = createWorker();
    const error = new Error(failure);
    const path = '/card/qr/card-qr.png';
    worker.network = request => {
      const { pathname } = requestUrl(request);
      if (pathname === path && failure === 'network rejection') throw error;
      if (pathname === path && failure === 'HTTP error') return new Response('unavailable', { status: 503 });
      return new Response(pathname);
    };
    worker.beforePut = async (_name, url) => {
      if (url.pathname === path && failure === 'write rejection') throw error;
    };
    await assert.rejects(worker.install(), failure === 'HTTP error' ? /Precache failed/ : error);
    assert.deepEqual(worker.lifecycle, []);
  });
}

test('activation retires the previous generation and claims clients after cleanup', async () => {
  const worker = createWorker();
  await worker.open('pages-v2');
  await worker.open('assets-v2');
  await worker.open('other-cache');
  await worker.install();
  assert.deepEqual(worker.cacheNames(), ['assets-v2', 'assets-v3', 'other-cache', 'pages-v2', 'pages-v3']);
  const deleting = deferred();
  const finish = deferred();
  worker.beforeDelete = async name => {
    if (name === 'assets-v2') {
      deleting.resolve();
      await finish.promise;
    }
  };

  const activating = worker.activate();
  try {
    await deleting.promise;
    assert.deepEqual(worker.lifecycle, ['skipWaiting']);
  } finally {
    finish.resolve();
    await activating;
  }
  assert.deepEqual(worker.cacheNames(), ['assets-v3', 'other-cache', 'pages-v3']);
  assert.deepEqual(worker.lifecycle, ['skipWaiting', 'claim']);
});

test('pages and both Theme controller files revalidate online and retain cached success on HTTP errors', async () => {
  const worker = createWorker();
  await worker.install();
  for (const [path, mode] of [['/card/', 'navigate'], ['/theme.css', 'cors'], ['/theme.js', 'navigate']]) {
    worker.networkCalls.length = 0;
    worker.network = () => new Response('updated ' + path);
    const online = worker.request(path, { mode });
    assert.equal(await (await online.response).text(), 'updated ' + path);
    await online.lifetime;
    assert.deepEqual(worker.networkCalls, [{ url: origin + path, cache: 'no-cache' }]);

    const errorResponse = new Response('upstream error', { status: 503 });
    worker.network = () => errorResponse;
    const httpError = worker.request(path, { mode });
    assert.equal(await httpError.response, errorResponse);
    await httpError.lifetime;

    worker.network = offline;
    const cached = worker.request(path, { mode });
    assert.equal(await (await cached.response).text(), 'updated ' + path);
    await cached.lifetime;
  }
});

test('page lookups ignore search and use the offline page on a miss', async () => {
  const worker = createWorker();
  await worker.install();
  worker.network = offline;

  for (const [path, expected] of [['/card/?from=qr', '/card/'], ['/never-seen?query=1', '/offline.html']]) {
    const request = worker.request(path, { mode: 'navigate' });
    assert.equal(await (await request.response).text(), expected);
    await request.lifetime;
  }
});

test('lookups use their own bucket and Theme controller files require an exact match', async () => {
  const worker = createWorker();
  await worker.install();
  const pages = await worker.open('pages-v3');
  const assets = await worker.open('assets-v3');
  await pages.put('/theme.css', new Response('wrong theme'));
  await pages.put('/theme.js?version=1', new Response('wrong theme query'));
  await pages.put('/bee-favicon.png', new Response('wrong static'));
  await pages.put('/uncached.png', new Response('wrong static miss'));
  await assets.put('/card/', new Response('wrong card'));
  await assets.put('/never-seen', new Response('wrong page miss'));

  for (const [path, mode, onlineBody] of [
    ['/card/', 'navigate', 'fresh'],
    ['/theme.css', 'cors', 'fresh'],
    ['/bee-favicon.png', 'cors', '/bee-favicon.png'],
  ]) {
    worker.network = offline;
    const cached = worker.request(path, { mode });
    assert.equal(await (await cached.response).text(), path);
    await cached.lifetime;

    worker.network = () => new Response('fresh');
    const online = worker.request(path, { mode });
    assert.equal(await (await online.response).text(), onlineBody);
    await online.lifetime;
  }

  worker.network = offline;
  const missingPage = worker.request('/never-seen', { mode: 'navigate' });
  assert.equal(await (await missingPage.response).text(), '/offline.html');
  await missingPage.lifetime;
  for (const path of ['/theme.js?version=1', '/uncached.png']) {
    const request = worker.request(path);
    await assert.rejects(request.response, /network unavailable/);
    await request.lifetime;
  }
});

test('a static hit returns while network revalidation is pending', async () => {
  const worker = createWorker();
  await worker.install();
  worker.networkCalls.length = 0;
  const finish = deferred();
  worker.network = async () => {
    await finish.promise;
    return new Response('refreshed image');
  };
  const request = worker.request('/bee-favicon.png');
  try {
    assert.equal(await (await request.response).text(), '/bee-favicon.png');
    assert.deepEqual(worker.networkCalls, [{ url: origin + '/bee-favicon.png', cache: 'no-cache' }]);
  } finally {
    finish.resolve();
    await request.lifetime;
  }
});

test('cache read and write failures leave selected responses usable', async () => {
  const worker = createWorker();
  await worker.install();
  worker.network = () => new Response('online');
  worker.beforePut = async () => { throw new Error('write failed'); };
  for (const [path, mode, expected] of [
    ['/card/', 'navigate', 'online'],
    ['/theme.js', 'cors', 'online'],
    ['/uncached.png', 'cors', 'online'],
    ['/bee-favicon.png', 'cors', '/bee-favicon.png'],
  ]) {
    const request = worker.request(path, { mode });
    assert.equal(await (await request.response).text(), expected);
    await request.lifetime;
  }

  worker.beforeMatch = async () => { throw new Error('read failed'); };
  const badMatch = worker.request('/bee-favicon.png');
  assert.equal(await (await badMatch.response).text(), 'online');
  await badMatch.lifetime;

  worker.beforeOpen = async () => { throw new Error('open failed'); };
  const badOpen = worker.request('/bee-favicon.png');
  assert.equal(await (await badOpen.response).text(), 'online');
  await badOpen.lifetime;
});

test('a rejected network fetch propagates on a total cache miss', async () => {
  const worker = createWorker();
  const error = new TypeError('original network failure');
  worker.network = () => { throw error; };
  for (const [path, mode] of [['/about', 'navigate'], ['/theme.js', 'cors'], ['/uncached.png', 'cors']]) {
    const request = worker.request(path, { mode });
    await assert.rejects(request.response, actual => actual === error);
    await request.lifetime;
  }
});

test('requests outside the policy pass through without network or cache work', async () => {
  const worker = createWorker();
  worker.beforeOpen = async () => assert.fail('a pass-through request opened a cache');
  for (const [path, options] of [
    ['/card/', { method: 'POST', mode: 'navigate' }],
    ['/theme.js', { method: 'HEAD' }],
    ['https://example.test/theme.js', {}],
    ['https://example.test/card/', { mode: 'navigate' }],
    ['/private/', { mode: 'navigate' }],
    ['/private', { mode: 'navigate' }],
    ['/private/file.js', {}],
    ['/contact-submit.php', { mode: 'navigate' }],
    ['/contact-submit.php/info', { mode: 'navigate' }],
    ['/card/other.vcf', {}],
    ['/unknown', {}],
  ]) {
    const request = worker.request(path, options);
    assert.equal(request.response, undefined, path);
    await request.lifetime;
  }
  assert.deepEqual(worker.cacheNames(), []);
  assert.deepEqual(worker.networkCalls, []);
});
