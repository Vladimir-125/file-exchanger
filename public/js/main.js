// Entry point: loads config and session, then routes.
//   /                 Send
//   /receive          Receive (key form)
//   /account          Account
//   /confirm/<token>  Confirm an account
//   /<key>            Receive that key (direct first, then stored)
//   /?shared=1        Send, with the files shared from another app (see /sw.js)

import { api, ApiError, friendlyError } from './api.js';
import * as account from './account.js';
import { registerServiceWorker, setupInstall, takeSharedFiles } from './pwa.js';
import * as receive from './receive.js';
import * as send from './send.js';
import { $, setText, showView } from './ui.js';

const app = {
  config: null,
  user: null,
  navigate(path) {
    if (location.pathname !== path) history.pushState(null, '', path);
    route();
  },
  setUser(user) {
    app.user = user;
    send.refreshUser();
  },
};

function route() {
  const path = location.pathname.replace(/\/+$/, '') || '/';
  if (path === '/') return send.show();
  if (path === '/receive') return receive.showForm();
  if (path === '/account') return account.show();
  const confirm = path.match(/^\/confirm\/([^/]+)$/);
  if (confirm) {
    let token = null; // a malformed escape shows the invalid-link text
    try {
      token = decodeURIComponent(confirm[1]);
    } catch {
      // keep null
    }
    return account.showConfirm(token);
  }
  const key = path.slice(1);
  if (!key.includes('/')) return receive.open(key);
  app.navigate('/');
}

// same-page links: <a data-nav> and any in-app link marked so by the views
document.addEventListener('click', (e) => {
  const link = e.target instanceof Element ? e.target.closest('a[data-nav]') : null;
  if (!link || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  app.navigate(link.getAttribute('href'));
});
window.addEventListener('popstate', route);

// the last config seen, so the app still opens offline (served from the service worker's cache)
const CONFIG_KEY = 'fx-config';

function savedConfig() {
  try {
    return JSON.parse(localStorage.getItem(CONFIG_KEY) ?? 'null');
  } catch {
    return null;
  }
}

async function load() {
  const [config, me] = await Promise.all([api.config(), api.me()]);
  app.config = config;
  app.user = me.user;
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  } catch {
    // storage full or blocked: only offline start is lost
  }
}

const RECONNECT_MS = 5000;
// started without reaching the server: running on the saved config until a reconnect succeeds
let offline = false;
let reconnectTimer = null;

function showOffline() {
  $('offline-notice').hidden = !offline && navigator.onLine !== false;
}

async function start() {
  try {
    await load();
  } catch (err) {
    const config = err instanceof ApiError && err.code === 'network' ? savedConfig() : null;
    if (!config) {
      showView('send');
      setText('send-error', `File Exchanger could not load: ${friendlyError(err)}`);
      await dropShared();
      return;
    }
    // the page came from the service worker's cache: open it with the last config, signed out
    app.config = config;
    app.user = null;
    offline = true;
    reconnectTimer = setInterval(reconnect, RECONNECT_MS);
  }
  showOffline();
  send.init(app);
  receive.init(app);
  account.init(app);
  route();
  await addShared();
}

/** The share flag of the URL (`1`, or `failed` when the worker could not keep the files), removed from it. */
function takeShareFlag() {
  const params = new URLSearchParams(location.search);
  const flag = params.get('shared');
  if (flag === null) return null;
  params.delete('shared');
  const query = params.toString();
  history.replaceState(null, '', location.pathname + (query ? `?${query}` : '') + location.hash);
  return flag;
}

/** Files shared from another app (share target): into the Send list, as if picked. */
async function addShared() {
  const flag = takeShareFlag();
  if (flag === null) return;
  const files = await takeSharedFiles();
  if (files.length > 0) send.addFiles(files);
  if (flag === 'failed') setText('send-error', 'The shared files could not be received. Please share them again.');
}

/** The app could not start: shared files cannot be added, so they are dropped, and the person told. */
async function dropShared() {
  const flag = takeShareFlag();
  if (flag === null) return;
  await takeSharedFiles();
  const before = $('send-error').textContent.trim();
  const sentence = /[.!?]$/.test(before) ? before : `${before}.`;
  setText('send-error', `${sentence} The shared files could not be added. Please share them again.`);
}

/** Back online after an offline start: the real config and the signed-in user. */
async function reconnect() {
  if (!offline) return;
  try {
    await load();
  } catch {
    return; // still unreachable: the timer or the next online event tries again
  }
  offline = false;
  clearInterval(reconnectTimer);
  showOffline();
  send.refreshConfig();
  receive.refreshConfig();
  app.setUser(app.user);
  // the Account view was drawn signed out; draw it again for whoever the server says is signed in
  if (location.pathname.replace(/\/+$/, '') === '/account') account.show();
}

registerServiceWorker();
setupInstall();
window.addEventListener('offline', showOffline);
window.addEventListener('online', () => {
  showOffline();
  reconnect();
});
$('main').setAttribute('aria-busy', 'true');
start().finally(() => $('main').removeAttribute('aria-busy'));
