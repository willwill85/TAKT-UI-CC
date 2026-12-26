'use strict';

// Keeps the phone page itself on the phone, so opening TAKT does not wait for the network: the page and its bundle come
// from here at once and are checked for a newer version behind it. Conversations and states are never kept here.

const CACHE = 'takt-page-1';
const KEEP_RE = /^\/(?:m\/app\.[0-9a-f]{12}\.(?:js|css)|vendor\/[\w-]+\.(?:js|css)|m\/icon-\d+\.png)$/;

async function tell(msg) {
  for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage(msg);
}

async function refresh(have) {
  const cache = await caches.open(CACHE);
  const res = await fetch('/', { cache: 'no-store', credentials: 'same-origin' });
  if (res.headers.get('X-Takt-Page') !== 'app') {
    if (res.ok) await cache.delete('/'); // no longer paired
    return res;
  }
  const text = await res.clone().text();
  const parts = Array.from(new Set(text.match(/\/m\/app\.[0-9a-f]{12}\.(?:js|css)/g) || []));
  await Promise.all(parts.map(async (p) => { if (!await cache.match(p)) await cache.add(p); }));
  const before = have ? await have.text() : '';
  await cache.put('/', res.clone());
  if (before && before !== text) {
    for (const k of await cache.keys()) {
      const p = new URL(k.url).pathname;
      if (p.startsWith('/m/app.') && !parts.includes(p)) await cache.delete(k);
    }
    await tell('new-version');
  }
  return res;
}

async function page(e) {
  const have = await (await caches.open(CACHE)).match('/');
  if (!have) return refresh(null);
  e.waitUntil(refresh(have.clone()).catch(() => {}));
  return have;
}

async function kept(req) {
  const cache = await caches.open(CACHE);
  const have = await cache.match(req, { ignoreSearch: true });
  if (have) return have;
  const res = await fetch(req);
  if (res.ok) await cache.put(req, res.clone());
  return res;
}

self.addEventListener('install', (e) => { e.waitUntil(refresh(null).catch(() => {}).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  if (u.pathname === '/' && e.request.mode === 'navigate') e.respondWith(page(e));
  else if (KEEP_RE.test(u.pathname)) e.respondWith(kept(e.request));
});
