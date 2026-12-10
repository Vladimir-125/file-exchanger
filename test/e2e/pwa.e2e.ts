import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { download, e2eSuite, file, open, signInApi, text, unzipStored, uploadFiles, waitText, waitView, type Harness } from './harness.ts';

/** Opens `path`, waits for the service worker, reloads and waits until it controls the page. */
async function controlled(page: Page, h: Harness, path = '/'): Promise<void> {
  await open(page, h, path);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.reload();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.waitForFunction(() => !document.getElementById('main')!.hasAttribute('aria-busy'));
}

/** Paths of everything in the service worker's caches. */
const cachedPaths = (page: Page) =>
  page.evaluate(async () => {
    const out: string[] = [];
    for (const name of await caches.keys()) {
      for (const req of await (await caches.open(name)).keys()) out.push(new URL(req.url).pathname);
    }
    return out;
  });

const loaded = (page: Page) =>
  page.waitForFunction(() => !document.getElementById('main')!.hasAttribute('aria-busy') && document.querySelector('.view:not([hidden])'));

type SharedFile = { name: string; type: string; content: string };

/**
 * What Android does for a share target: a multipart POST navigation to /share-target, here from a form in
 * the current page (so from its origin).
 */
function submitShare(page: Page, files: SharedFile[], action = '/share-target'): Promise<void> {
  return page.evaluate(
    ({ files, action }) => {
      const form = document.createElement('form');
      form.method = 'POST';
      form.action = action;
      form.enctype = 'multipart/form-data';
      const input = document.createElement('input');
      input.type = 'file';
      input.name = 'files';
      input.multiple = true;
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(new File([f.content], f.name, { type: f.type }));
      input.files = dt.files;
      const title = document.createElement('input');
      title.name = 'title';
      title.value = 'ignored';
      form.append(input, title);
      document.body.append(form);
      form.submit();
    },
    { files, action },
  );
}

/** How many shared files wait in the worker's store. */
const pendingShared = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open('fx-share', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('files');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const get = db.transaction('files').objectStore('files').get('pending');
          get.onsuccess = () => {
            db.close();
            resolve(Array.isArray(get.result) ? get.result.length : 0);
          };
        };
      }),
  );

/** A share POSTed with fetch from the page (the worker answers it too); resolves with the final URL. */
const fetchShare = (page: Page, names: string[]) =>
  page.evaluate(async (names) => {
    const form = new FormData();
    for (const n of names) form.append('files', new File([n], n));
    return (await fetch('/share-target', { method: 'POST', body: form })).url;
  }, names);

/**
 * A proxy in front of the app that stamps a build id into index.html (a meta tag), main.js (a global) and
 * sw.js (its VERSION). Changing `build` is a deploy: the HTML, the JS and the worker all change together.
 */
async function deployProxy(target: string) {
  const state = { build: 'A' };
  const server = http.createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v !== 'string') continue;
        if (/^(host|connection|keep-alive|transfer-encoding|content-length|if-none-match|if-modified-since|expect)$/i.test(k)) continue;
        headers.set(k, v);
      }
      const upstream = await fetch(new URL(req.url!, target), {
        method: req.method,
        headers,
        body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
        redirect: 'manual',
      });
      let body = Buffer.from(await upstream.arrayBuffer());
      const path = new URL(req.url!, target).pathname;
      const type = upstream.headers.get('content-type') ?? '';
      const build = state.build;
      if (path === '/sw.js') body = Buffer.from(body.toString('utf8').replace(/const VERSION = '(\w+)';/, `const VERSION = '$1${build}';`));
      else if (path === '/js/main.js') body = Buffer.from(`${body.toString('utf8')}\nglobalThis.fxBuild = '${build}';\n`);
      else if (type.startsWith('text/html')) {
        body = Buffer.from(body.toString('utf8').replace('<head>', `<head><meta name="fx-build" content="${build}">`));
      }
      const out: Record<string, string | string[]> = {};
      upstream.headers.forEach((v, k) => {
        if (!/^(content-length|content-encoding|transfer-encoding|connection|etag|last-modified|set-cookie)$/i.test(k)) out[k] = v;
      });
      const cookies = upstream.headers.getSetCookie();
      if (cookies.length > 0) out['set-cookie'] = cookies;
      out['content-length'] = String(body.length);
      res.writeHead(upstream.status, out).end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.destroy();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    state,
    url: (path: string) => `${base}${path}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** The build of the page's HTML and of its JS. */
const builds = (page: Page) =>
  page.evaluate(() => ({
    html: document.querySelector<HTMLMetaElement>('meta[name="fx-build"]')?.content,
    js: (globalThis as unknown as { fxBuild?: string }).fxBuild,
  }));

e2eSuite('installable app', (h) => {
  test('the service worker registers, precaches the shell and controls the page after a reload', async () => {
    const page = await h.newPage();
    await controlled(page, h);
    const scope = await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.scope);
    assert.equal(scope, h.url('/'));
    const cached = await cachedPaths(page);
    for (const p of ['/', '/index.html', '/styles.css', '/js/main.js', '/js/pwa.js', '/manifest.webmanifest']) {
      assert.ok(cached.includes(p), p);
    }
    // shell files now come from the worker
    const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith('/styles.css')), page.reload()]);
    assert.equal(res.fromServiceWorker(), true);
  });

  test('the manifest link resolves and Chrome parses the manifest without errors', async () => {
    const page = await h.newPage();
    await open(page, h, '/');
    const href = await page.evaluate(() => document.querySelector<HTMLLinkElement>('link[rel="manifest"]')!.href);
    assert.equal(href, h.url('/manifest.webmanifest'));
    const res = await page.request.get(href);
    assert.equal(res.status(), 200);
    assert.equal(((await res.json()) as { name: string }).name, 'File Exchanger');
    const cdp = await page.context().newCDPSession(page);
    const manifest = (await cdp.send('Page.getAppManifest')) as { url: string; errors: unknown[]; data?: string };
    assert.equal(manifest.url, href);
    assert.deepEqual(manifest.errors, []);
    assert.ok(manifest.data && manifest.data.includes('share_target'));
  });

  test('offline, the app shell still opens, API actions say the device is offline, and it recovers online', async () => {
    const page = await h.newPage();
    await controlled(page, h);
    const key = await uploadFiles(page, [file('offline.txt', 40, 3)]);
    assert.equal(await page.locator('#offline-notice').isVisible(), false);

    // the connection drops under an open page: the browser reports it, so the text says offline
    await page.context().setOffline(true);
    await page.locator('#offline-notice').waitFor({ state: 'visible' });
    await page.click('.nav a[data-tab="receive"]');
    await page.fill('#key-input', key);
    await page.press('#key-input', 'Enter');
    await waitText(page, '#receive-error', 'You are offline. Connect to the internet and try again.');

    // a new page load while offline: the shell comes from the worker's cache
    await page.goto(h.url('/receive'));
    await waitView(page, 'receive');
    await page.locator('#offline-notice').waitFor({ state: 'visible' });
    await page.fill('#key-input', key);
    await page.press('#key-input', 'Enter');
    // headless Chrome reports navigator.onLine true in a document loaded while emulating offline, so either text
    await waitText(page, '#receive-error', /^(You are offline|Could not reach the server)\./);

    await page.context().setOffline(false);
    await page.locator('#offline-notice').waitFor({ state: 'hidden' });
    await page.click('.nav a[data-tab="receive"]');
    await page.fill('#key-input', key);
    await page.press('#key-input', 'Enter');
    await page.locator('#receive-box').waitFor();
    assert.deepEqual(await page.locator('#receive-files .name').allTextContents(), ['offline.txt']);
  });

  test('back online after an offline start, the real config and the signed-in account show', async () => {
    const page = await h.newPage();
    await signInApi(page, h, `reconnect${Date.now()}@example.com`);
    await controlled(page, h, '/account');
    await page.locator('#account-in').waitFor();
    // the saved config is stale: the reconnect must replace it on the page
    await page.evaluate(() => {
      const config = JSON.parse(localStorage.getItem('fx-config')!);
      config.maxFilesPerTransfer = 99;
      localStorage.setItem('fx-config', JSON.stringify(config));
    });

    await page.context().setOffline(true);
    await page.goto(h.url('/account'));
    await waitView(page, 'account');
    await page.locator('#offline-notice').waitFor({ state: 'visible' });
    await page.locator('#account-out').waitFor();
    assert.match(await text(page, '#limits'), /^Up to 99 files/);

    await page.context().setOffline(false);
    await page.locator('#offline-notice').waitFor({ state: 'hidden' });
    await page.locator('#account-in').waitFor();
    assert.match(await text(page, '#account-name'), /Tester/);
    assert.match(await text(page, '#limits'), /^Up to 3 files/);
  });

  test('downloads always come from the network, never from the worker or its cache', async () => {
    const page = await h.newPage();
    await controlled(page, h);
    const files = [file('a.bin', 2000, 5), file('b.bin', 3000, 6)];
    const key = await uploadFiles(page, files);
    await page.goto(h.url(`/${key}`));
    await page.locator('#receive-box').waitFor();
    assert.ok(await page.evaluate(() => navigator.serviceWorker.controller !== null));

    const zip = await download(page, '#receive-zip');
    assert.deepEqual(unzipStored(zip.data).get('a.bin'), files[0]!.buffer);
    const href = (await page.locator('#receive-files a').first().getAttribute('href')) ?? '';
    assert.ok(href?.startsWith('/api/'));
    const [res, size] = await Promise.all([
      page.waitForResponse((r) => r.url() === h.url(href)),
      page.evaluate(async (url) => (await (await fetch(url)).arrayBuffer()).byteLength, href),
    ]);
    assert.equal(res.fromServiceWorker(), false);
    assert.equal(size, 2000);
    assert.deepEqual(
      (await cachedPaths(page)).filter((p) => p.startsWith('/api')),
      [],
    );
    // nothing to fall back on offline: the download fails instead of serving old bytes
    await page.context().setOffline(true);
    const offline = await page.evaluate(async (url) => fetch(url).then(() => 'ok', () => 'failed'), href);
    assert.equal(offline, 'failed');
    await page.context().setOffline(false);
  });

  test('files shared to the app land in the Send list and upload', async () => {
    const page = await h.newPage();
    await controlled(page, h);
    await submitShare(page, [
      { name: 'shared photo.jpg', type: 'image/jpeg', content: 'x'.repeat(1500) },
      { name: 'note.txt', type: 'text/plain', content: 'hello shared' },
    ]);
    await page.locator('#send-files li').nth(1).waitFor();
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, '/');
    assert.deepEqual(await page.locator('#send-files .name').allTextContents(), ['shared photo.jpg', 'note.txt']);
    assert.deepEqual(await page.locator('#send-files .size').allTextContents(), ['1.5 KB', '12 B']);

    await page.click('#btn-upload');
    await waitView(page, 'result');
    assert.deepEqual(await page.locator('#result-files .name').allTextContents(), ['shared photo.jpg', 'note.txt']);
    const key = await text(page, '#result-key');
    const res = await page.request.get(h.url(`/api/transfers/${key}`));
    const view = (await res.json()) as { files: { name: string; size: number }[] };
    assert.deepEqual(
      view.files.map((f) => [f.name, f.size]),
      [
        ['shared photo.jpg', 1500],
        ['note.txt', 12],
      ],
    );

    // the store was emptied: opening the shared link again adds nothing
    await page.goto(h.url('/?shared=1'));
    await waitView(page, 'send');
    await page.waitForURL(h.url('/'));
    assert.equal(await page.locator('#send-files li').count(), 0);
  });

  test('shares that arrive before the page opens add up; a share that cannot be stored says so', async () => {
    const page = await h.newPage();
    await controlled(page, h);
    assert.match(await fetchShare(page, ['one.txt', 'two.txt']), /\/\?shared=1$/);
    assert.match(await fetchShare(page, ['three.txt']), /\/\?shared=1$/);
    await page.goto(h.url('/?shared=1'));
    await page.locator('#send-files li').nth(2).waitFor();
    assert.deepEqual(await page.locator('#send-files .name').allTextContents(), ['one.txt', 'two.txt', 'three.txt']);
    assert.equal(await pendingShared(page), 0);

    // a body the worker cannot read: nothing stored, and the page says so
    const failed = await page.evaluate(async () => {
      const res = await fetch('/share-target', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=nope' },
        body: 'not multipart',
      });
      return res.url;
    });
    assert.match(failed, /\/\?shared=failed$/);
    await page.goto(failed);
    await waitText(page, '#send-error', 'The shared files could not be received. Please share them again.');
    await page.waitForURL(h.url('/'));
  });

  test('a share POST from another site is ignored', async () => {
    const page = await h.newPage();
    await controlled(page, h);
    await page.route('http://evil.test/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>x</title><p>x</p>' }),
    );
    await page.goto('http://evil.test/');
    await submitShare(page, [{ name: 'injected.txt', type: 'text/plain', content: 'gotcha' }], h.url('/share-target'));
    await page.waitForURL(h.url('/'));
    await loaded(page);
    assert.equal(await page.locator('#send-files li').count(), 0);
    assert.equal(await pendingShared(page), 0);

    // the same with the referrer hidden: the request then carries Origin: null
    await page.goto('http://evil.test/');
    await page.evaluate(() => {
      const meta = document.createElement('meta');
      meta.name = 'referrer';
      meta.content = 'no-referrer';
      document.head.append(meta);
    });
    await submitShare(page, [{ name: 'injected.txt', type: 'text/plain', content: 'gotcha' }], h.url('/share-target'));
    await page.waitForURL(h.url('/'));
    await loaded(page);
    assert.equal(await page.locator('#send-files li').count(), 0);
    assert.equal(await pendingShared(page), 0);
  });

  test('when the app cannot load, a pending share is cleared and reported', async () => {
    const page = await h.newPage();
    await controlled(page, h);
    await page.route('**/api/config', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'unavailable', message: 'Down' } }),
      }),
    );
    await submitShare(page, [{ name: 'lost.txt', type: 'text/plain', content: 'lost' }]);
    await waitText(page, '#send-error', /could not load: Down\. The shared files could not be added/);
    await page.waitForURL(h.url('/'));
    assert.equal(await pendingShared(page), 0);
  });

  test('after a deploy, a page never runs new HTML with old JS, and gets the update notice', async () => {
    const proxy = await deployProxy(h.app.base);
    try {
      const page = await h.newPage();
      await page.goto(proxy.url('/'));
      await loaded(page);
      await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
      await page.reload();
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
      await loaded(page);
      assert.deepEqual(await builds(page), { html: 'A', js: 'A' });

      proxy.state.build = 'B';
      await page.reload();
      await loaded(page);
      const first = await builds(page);
      assert.equal(first.html, first.js, `HTML ${first.html} with JS ${first.js}`);
      await page.locator('#update-notice').waitFor();
      await Promise.all([page.waitForEvent('load'), page.click('#update-notice button.primary')]);
      await loaded(page);
      assert.deepEqual(await builds(page), { html: 'B', js: 'B' });
    } finally {
      await proxy.close();
    }
  });

  test('a page that was not controlled when it loaded still gets the update notice', async () => {
    const proxy = await deployProxy(h.app.base);
    try {
      const page = await h.newPage();
      await page.goto(proxy.url('/'));
      await loaded(page);
      // the first worker claims the page: that is not an update
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
      assert.equal(await page.locator('#update-notice').count(), 0);

      proxy.state.build = 'B';
      await page.evaluate(async () => {
        await (await navigator.serviceWorker.getRegistration())!.update();
      });
      await page.locator('#update-notice').waitFor();
      assert.equal(await page.locator('#update-notice').count(), 1);
    } finally {
      await proxy.close();
    }
  });

  test('the Install button shows only after the browser offers installing', async () => {
    const page = await h.newPage();
    await open(page, h, '/');
    assert.equal(await page.locator('#btn-install').isVisible(), false);
    await page.evaluate(() => {
      const e = new Event('beforeinstallprompt', { cancelable: true }) as Event & { prompt(): Promise<void> };
      e.prompt = async () => {
        (window as unknown as { prompted: number }).prompted = 1;
      };
      window.dispatchEvent(e);
    });
    await page.locator('#btn-install').waitFor({ state: 'visible' });
    assert.match(await text(page, '#btn-install'), /Install app/);
    await page.click('#btn-install');
    await page.locator('#btn-install').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => (window as unknown as { prompted?: number }).prompted), 1);

    // offered again, then installed some other way: hidden
    await page.evaluate(() => window.dispatchEvent(new Event('beforeinstallprompt', { cancelable: true })));
    await page.locator('#btn-install').waitFor({ state: 'visible' });
    await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
    await page.locator('#btn-install').waitFor({ state: 'hidden' });
  });
});
