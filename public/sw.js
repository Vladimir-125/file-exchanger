// Service worker: opens the app shell offline and receives files shared from other apps (Android share target).
//
// Rules (also in CLAUDE.md):
// - Only the app shell (SHELL) is cached, in one cache named after VERSION. VERSION is a hash of the shell
//   files, checked by test/pwa.test.ts: any change to a shell file changes VERSION, so the browser sees a new
//   sw.js (served with no-cache), installs it, and the new worker takes over at once (skipWaiting + claim) and
//   deletes the old cache. Pages open at that moment get a "reload" notice (public/js/pwa.js).
// - Page loads (navigations) go to the network first; only when it cannot be reached does the cached
//   index.html answer, so the app opens offline. Shell files come from the cache.
// - Never touched: /api/* (file and zip downloads included), /ws, other origins, anything but GET (except
//   the share target POST), and requests with a Range header. Those go straight to the network.

const VERSION = 'daba4961db';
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
    event.respondWith(receiveShare(request));
    return;
  }
  if (request.method !== 'GET' || request.headers.has('range')) return;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/') || url.pathname === '/ws') return;
  if (request.mode === 'navigate') {
    event.respondWith(navigate(request));
    return;
  }
  if (SHELL_PATHS.has(url.pathname) && url.search === '') event.respondWith(fromShell(request));
});

async function navigate(request) {
  try {
    return await fetch(request);
  } catch (err) {
    const cache = await caches.open(CACHE);
    const shell = (await cache.match('/index.html')) ?? (await cache.match('/'));
    if (shell) return shell;
    throw err;
  }
}

async function fromShell(request) {
  const cache = await caches.open(CACHE);
  return (await cache.match(request)) ?? fetch(request);
}

/** Keeps the shared files for the page, then opens it; the page adds them to the Send list. */
async function receiveShare(request) {
  try {
    const form = await request.formData();
    const files = form.getAll('files').filter((f) => typeof f !== 'string');
    await putShared(files);
  } catch {
    // nothing usable was shared: the app opens anyway
  }
  return Response.redirect(new URL('/?shared=1', self.location.origin).href, 303);
}

function putShared(files) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(SHARE_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(SHARE_STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(SHARE_STORE, 'readwrite');
      tx.objectStore(SHARE_STORE).put(files, SHARE_KEY);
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
