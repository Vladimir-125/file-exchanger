// Installable app: service worker registration, the update notice, the Install button
// and files shared from other apps (share target, handled in /sw.js). Nothing here may break the app:
// every browser API is checked first and every failure is swallowed.

import { $, h } from './ui.js';

// the same names as in /sw.js
const SHARE_DB = 'fx-share';
const SHARE_STORE = 'files';
const SHARE_KEY = 'pending';

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  // A new worker took over: this page's scripts are older than the server's. The one exception is the very
  // first worker claiming a page that had none, which is the same version the page already runs.
  let hadController = Boolean(sw.controller);
  sw.addEventListener('controllerchange', () => {
    if (!hadController) {
      hadController = true;
      return;
    }
    showUpdated();
  });
  sw.register('/sw.js', { scope: '/' }).catch(() => {
    // no offline support, the app works as before
  });
}

function showUpdated() {
  if ($('update-notice')) return;
  const item = h(
    'li',
    { className: 'notice', id: 'update-notice' },
    h('p', {}, 'A new version of File Exchanger is available.'),
    h(
      'div',
      { className: 'actions' },
      h('button', { type: 'button', className: 'btn primary', onclick: () => location.reload() }, 'Reload'),
      h('button', { type: 'button', className: 'btn', onclick: () => item.remove() }, 'Later'),
    ),
  );
  $('upload-notices').append(item);
}

const standalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;

/** The Install button appears only when the browser offers installing (never on iOS, never once installed). */
export function setupInstall() {
  const button = $('btn-install');
  let prompt = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // no mini-infobar: the button asks instead
    if (standalone()) return;
    prompt = e;
    button.hidden = false;
  });
  window.addEventListener('appinstalled', () => {
    prompt = null;
    button.hidden = true;
  });
  button.addEventListener('click', async () => {
    const event = prompt;
    prompt = null;
    button.hidden = true;
    if (!event) return;
    // if it is dismissed, the browser may offer again later through a new beforeinstallprompt
    try {
      await event.prompt();
    } catch {
      // the browser refused to show the prompt
    }
  });
}

/** Files shared to the app (stored by /sw.js), removed from the store as they are taken. Never rejects. */
export function takeSharedFiles() {
  if (!('indexedDB' in window)) return Promise.resolve([]);
  return new Promise((resolve) => {
    let open;
    try {
      open = indexedDB.open(SHARE_DB, 1);
    } catch {
      return resolve([]);
    }
    open.onupgradeneeded = () => open.result.createObjectStore(SHARE_STORE);
    open.onerror = () => resolve([]);
    open.onsuccess = () => {
      const db = open.result;
      let files = [];
      try {
        const tx = db.transaction(SHARE_STORE, 'readwrite');
        const store = tx.objectStore(SHARE_STORE);
        const get = store.get(SHARE_KEY);
        get.onsuccess = () => {
          if (Array.isArray(get.result)) files = get.result.filter((f) => f instanceof Blob);
          store.delete(SHARE_KEY);
        };
        tx.oncomplete = () => {
          db.close();
          resolve(files);
        };
        tx.onerror = tx.onabort = () => {
          db.close();
          resolve([]);
        };
      } catch {
        db.close();
        resolve([]);
      }
    };
  });
}
