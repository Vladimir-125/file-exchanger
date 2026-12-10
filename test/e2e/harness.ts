// Shared setup for the browser end-to-end tests (`npm run test:e2e`).
// Each test file gets one real app (makeTestApp: temp data dir, random port, mail kept in memory)
// and one headless Chrome; every test gets fresh browser contexts, so tests stay independent.
// Without a browser at CHROME_PATH (default /usr/bin/google-chrome) every suite is skipped.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, afterEach, before, describe } from 'node:test';
import { chromium, type Browser, type BrowserContext, type Download, type Page } from 'playwright-core';
import { makeTestApp, type TestApp } from '../helpers.ts';

export const chromePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const skip = fs.existsSync(chromePath)
  ? false
  : `no browser at ${chromePath}: set CHROME_PATH to a Chrome or Chromium binary to run the e2e tests`;

/** Small limits so the limit errors are cheap to reach; several chunks per file; no STUN server. */
export const E2E_ENV: Record<string, string> = {
  MAX_FILES_PER_TRANSFER: '3',
  MAX_FILE_MB: '1',
  MAX_TRANSFER_MB: '2',
  CHUNK_MB: '0.25',
  STUN_URLS: '',
};

export type Harness = {
  readonly app: TestApp;
  url(path: string): string;
  /** A page in a new browser context; its page errors fail the test. */
  newPage(opts?: { viewport?: { width: number; height: number } }): Promise<Page>;
};

export function e2eSuite(name: string, fn: (h: Harness) => void, opts: { configEnv?: Record<string, string> } = {}): void {
  describe(name, { skip }, () => {
    let browser: Browser;
    let app: TestApp;
    let contexts: BrowserContext[] = [];
    let errors: string[] = [];

    before(async () => {
      [browser, app] = await Promise.all([
        chromium.launch({
          executablePath: chromePath,
          headless: true,
          // host candidates as plain IPs, so two contexts on one machine can connect directly
          args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
        }),
        makeTestApp({ configEnv: { ...E2E_ENV, ...opts.configEnv } }),
      ]);
    });
    after(async () => {
      await browser?.close();
      await app?.close();
    });
    afterEach(async () => {
      const open = contexts;
      contexts = [];
      await Promise.all(open.map((c) => c.close()));
      const seen = errors;
      errors = [];
      assert.deepEqual(seen, [], 'uncaught page errors');
    });

    fn({
      get app() {
        return app;
      },
      url: (path) => `${app.base}${path}`,
      async newPage({ viewport } = {}) {
        const context = await browser.newContext({ viewport: viewport ?? { width: 1280, height: 900 }, acceptDownloads: true });
        context.setDefaultTimeout(10_000);
        contexts.push(context);
        const page = await context.newPage();
        page.on('pageerror', (err) => errors.push(`${page.url()}: ${err.message}`));
        return page;
      },
    });
  });
}

/** Deterministic test bytes. */
export function bytes(n: number, seed = 1): Buffer {
  const buf = Buffer.alloc(n);
  let x = seed * 2654435761;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    buf[i] = x >>> 24;
  }
  return buf;
}

export type TestFile = { name: string; mimeType: string; buffer: Buffer };
export const file = (name: string, size: number, seed = 1): TestFile => ({
  name,
  mimeType: 'application/octet-stream',
  buffer: bytes(size, seed),
});

/** Opens the app at `path` and waits until it has loaded its config and routed. */
export async function open(page: Page, h: Harness, path: string): Promise<void> {
  await page.goto(h.url(path));
  await page.waitForFunction(() => !document.getElementById('main')!.hasAttribute('aria-busy') && document.querySelector('.view:not([hidden])'));
}

/** The id of the one visible view, e.g. 'send'. */
export const visibleView = (page: Page) =>
  page.evaluate(() => [...document.querySelectorAll('.view:not([hidden])')].map((v) => v.id.replace(/^view-/, '')).join(','));

export async function waitView(page: Page, name: string): Promise<void> {
  await page.locator(`#view-${name}`).waitFor({ state: 'visible' });
}

/** Waits until the element is visible and its text matches. */
export async function waitText(page: Page, selector: string, text: RegExp | string): Promise<void> {
  await page.locator(selector).filter({ hasText: text }).waitFor({ state: 'visible' });
}

export const text = async (page: Page, selector: string) => ((await page.locator(selector).textContent()) ?? '').trim();

/** Clicks `selector` and returns the bytes of the download it starts. */
export async function download(page: Page, selector: string): Promise<{ name: string; data: Buffer }> {
  const [d] = await Promise.all([page.waitForEvent('download'), page.locator(selector).click()]);
  return { name: d.suggestedFilename(), data: await readDownload(d) };
}

async function readDownload(d: Download): Promise<Buffer> {
  const failure = await d.failure();
  assert.equal(failure, null, `download failed: ${failure}`);
  return fs.promises.readFile(await d.path());
}

/** Picks files on the Send view and uploads them; resolves with the key once Ready to share shows. */
export async function uploadFiles(page: Page, files: TestFile[], password?: string): Promise<string> {
  await page.setInputFiles('#file-input', files);
  if (password !== undefined) await page.fill('#send-password', password);
  await page.click('#btn-upload');
  await waitView(page, 'result');
  return text(page, '#result-key');
}

/** Signs up and confirms through the API, so the page's context is signed in. */
export async function signInApi(page: Page, h: Harness, email: string, password = 'password1', name = 'Tester'): Promise<void> {
  const req = page.context().request;
  const signup = await req.post(h.url('/api/auth/signup'), { data: { name, email, password } });
  assert.ok(signup.ok(), `signup: ${signup.status()}`);
  const token = confirmLink(h, email).split('/confirm/')[1];
  const res = await req.post(h.url('/api/auth/confirm'), { data: { token, password } });
  assert.equal(res.status(), 200, `confirm: ${await res.text()}`);
}

/** The confirmation link last mailed to `email`. */
export function confirmLink(h: Harness, email: string): string {
  const mail = h.app.mail.findLast((m) => m.to === email);
  assert.ok(mail, `no mail to ${email}`);
  const link = mail.text.match(/https?:\/\/\S+\/confirm\/[A-Za-z0-9_-]+/)?.[0];
  assert.ok(link, `no confirmation link in: ${mail.text}`);
  return link;
}

/** Entries of a stored (uncompressed) zip, read through its central directory. */
export function unzipStored(zip: Buffer): Map<string, Buffer> {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, 'not a zip');
  const count = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    assert.equal(zip.readUInt32LE(p), 0x02014b50, 'bad central directory entry');
    const method = zip.readUInt16LE(p + 10);
    const size = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const local = zip.readUInt32LE(p + 42);
    const name = zip.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    assert.equal(method, 0, `${name} is not stored`);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    out.set(name, zip.subarray(start, start + size));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** Whether the page scrolls sideways. */
export const overflowX = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
