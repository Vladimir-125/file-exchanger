// Service worker: opens the app shell offline and receives files shared from other apps (Android share target).
//
// Rules (also in CLAUDE.md):
// - Only the app shell (SHELL) is cached, in one cache named after VERSION. VERSION is a hash of the shell
//   files, checked by test/pwa.test.ts: any change to a shell file changes VERSION, so the browser sees a new
//   sw.js (served with no-cache), installs it, and the new worker takes over at once (skipWaiting + claim) and
//   deletes the old cache. Pages open at that moment get a "reload" notice (public/js/pwa.js).
// - One version per page: app page loads (navigations to the app's routes) get index.html from the same cache
//   as the JS and CSS it loads, never fresh HTML next to cached scripts. The network answers only when the
//   cache has no copy. A new version reaches a page through the update notice; the next load uses it.
// - Never touched: /api/* (file and zip downloads included), /ws, other origins, anything but GET (except
//   the share target POST), and requests with a Range header. Those go straight to the network.

const VERSION = 'b597ea59c9';
const CACHE = `fx-shell-${VERSION}`;
const SHELL = [
  '/',
  '/index.html',
  '/styles.css',
  '/favicon.svg',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/vendor/qrcode.min.js',
  '/js/main.js',
  '/js/api.js',
  '/js/account.js',
  '/js/receive.js',
  '/js/send.js',
  '/js/ui.js',
  '/js/direct.js',
  '/js/upload.js',
  '/js/fileName.js',
  '/js/qr.js',
  '/js/pwa.js',
];
const SHELL_PATHS = new Set(SHELL);

// the page routes of main.js; any other navigation goes to the network untouched
const APP_ROUTE = /^\/(?:index\.html|confirm\/[^/]+\/?|[A-Za-z0-9-]{4,16}\/?)?$/;

// where shared files wait for the page; the same names are used in public/js/pwa.js
const SHARE_DB = 'fx-share';
const SHARE_STORE = 'files';
const SHARE_KEY = 'pending';

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // 'reload' skips the HTTP cache, so a new version never stores an older copy of a file
      await cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' })));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name !== CACHE && name.startsWith('fx-shell-')) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/share-target' && request.method === 'POST') {
    event.respondWith(receiveShare(event));
    return;
  }
  if (request.method !== 'GET' || request.headers.has('range')) return;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/') || url.pathname === '/ws') return;
  if (request.mode === 'navigate') {
    if (APP_ROUTE.test(url.pathname)) event.respondWith(fromShell('/index.html'));
    return;
  }
  if (SHELL_PATHS.has(url.pathname) && url.search === '') event.respondWith(fromShell(request));
});

/** The cached copy, or the network when this version's cache does not have it. */
async function fromShell(request) {
  const cache = await caches.open(CACHE);
  return (await cache.match(request)) ?? fetch(request);
}

const redirect = (path) => Response.redirect(new URL(path, self.location.origin).href, 303);

/**
 * Whether a share POST may fill the Send list: only the browser's own share sheet or a page of this app.
 * - Sec-Fetch-Site decides when the worker can see it ('none' or 'same-origin'); Chrome hides it from workers.
 * - Otherwise the initiating page decides: Chrome gives the worker its client id, and clients.get() only finds
 *   clients of this origin, so a form or fetch on another site (whatever its Origin, "null" included) is refused.
 * - No initiator at all is a navigation the browser started itself, as the share sheet does: accepted unless
 *   it names a foreign Origin. A website cannot start a navigation without being its initiator in Chrome; a
 *   browser that hides the initiator would accept a "null" Origin here, which at worst lists files the person
 *   still has to choose to send.
 */
async function trustedShare(event) {
  const request = event.request;
  const site = request.headers.get('sec-fetch-site');
  if (site !== null) return site === 'none' || site === 'same-origin';
  if (event.clientId) return Boolean(await self.clients.get(event.clientId));
  const origin = request.headers.get('origin');
  return origin === null || origin === 'null' || origin === self.location.origin;
}

/** Keeps the shared files for the page, then opens it; the page adds them to the Send list. */
async function receiveShare(event) {
  const request = event.request;
  if (!(await trustedShare(event))) return redirect('/');
  try {
    const form = await request.formData();
    const files = form.getAll('files').filter((f) => typeof f !== 'string');
    if (files.length > 0) await putShared(files);
  } catch {
    return redirect('/?shared=failed');
  }
  return redirect('/?shared=1');
}

/** Adds files to the pending list: shares that arrive before the page takes them add up. */
function putShared(files) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(SHARE_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(SHARE_STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(SHARE_STORE, 'readwrite');
      const store = tx.objectStore(SHARE_STORE);
      const get = store.get(SHARE_KEY);
      get.onsuccess = () => store.put([...(Array.isArray(get.result) ? get.result : []), ...files], SHARE_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}
