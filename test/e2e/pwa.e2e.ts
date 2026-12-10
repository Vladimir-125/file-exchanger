import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { download, e2eSuite, file, open, text, unzipStored, uploadFiles, waitText, waitView, type Harness } from './harness.ts';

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

    await page.context().setOffline(true);
    await page.goto(h.url('/receive'));
    await waitView(page, 'receive');
    await page.locator('#offline-notice').waitFor({ state: 'visible' });
    await page.fill('#key-input', key);
    await page.press('#key-input', 'Enter');
    await waitText(page, '#receive-error', 'You seem to be offline: the server could not be reached.');

    await page.context().setOffline(false);
    await page.locator('#offline-notice').waitFor({ state: 'hidden' });
    await page.click('.nav a[data-tab="receive"]');
    await page.fill('#key-input', key);
    await page.press('#key-input', 'Enter');
    await page.locator('#receive-box').waitFor();
    assert.deepEqual(await page.locator('#receive-files .name').allTextContents(), ['offline.txt']);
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
    // what Android does for a share target: a multipart POST navigation
    await page.evaluate(() => {
      const form = document.createElement('form');
      form.method = 'POST';
      form.action = '/share-target';
      form.enctype = 'multipart/form-data';
      const input = document.createElement('input');
      input.type = 'file';
      input.name = 'files';
      input.multiple = true;
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(1500).fill(7)], 'shared photo.jpg', { type: 'image/jpeg' }));
      dt.items.add(new File(['hello shared'], 'note.txt', { type: 'text/plain' }));
      input.files = dt.files;
      const title = document.createElement('input');
      title.name = 'title';
      title.value = 'ignored';
      form.append(input, title);
      document.body.append(form);
      form.submit();
    });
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
