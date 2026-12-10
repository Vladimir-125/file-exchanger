import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ApiError, friendlyError } from '../public/js/api.js';
import { makeTestApp, type TestApp } from './helpers.ts';

const publicDir = fileURLToPath(new URL('../public', import.meta.url));
const swSource = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8');

/** The SHELL array of public/sw.js. */
function shellList(): string[] {
  const body = swSource.match(/const SHELL = \[([\s\S]*?)\];/)?.[1];
  assert.ok(body, 'no SHELL list in sw.js');
  return [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

/** A shell URL's file in public/ ('/' is index.html). */
const fileOf = (url: string) => path.join(publicDir, url === '/' ? 'index.html' : url.slice(1));

/** What VERSION in sw.js must be: a hash of every shell file's path and bytes. */
function shellHash(): string {
  const hash = crypto.createHash('sha256');
  for (const url of shellList()) {
    hash.update(`${url}\n`);
    hash.update(fs.readFileSync(fileOf(url)));
  }
  return hash.digest('hex').slice(0, 10);
}

/** Width and height from a PNG's IHDR chunk. */
function pngSize(buf: Buffer): { width: number; height: number } {
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'not a PNG');
  assert.equal(buf.subarray(12, 16).toString('latin1'), 'IHDR');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

type Manifest = {
  id: string;
  name: string;
  short_name: string;
  start_url: string;
  scope: string;
  display: string;
  theme_color: string;
  background_color: string;
  icons: { src: string; sizes: string; type: string; purpose: string }[];
  share_target: {
    action: string;
    method: string;
    enctype: string;
    params: { files: { name: string; accept: string[] }[] };
  };
};

describe('installable app', () => {
  let t: TestApp;
  before(async () => {
    t = await makeTestApp();
  });
  after(async () => {
    await t.close();
  });

  it('serves the manifest as application/manifest+json with the required fields', async () => {
    const res = await fetch(`${t.base}/manifest.webmanifest`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^application\/manifest\+json\b/);
    const m = (await res.json()) as Manifest;
    assert.equal(m.id, '/');
    assert.equal(m.name, 'File Exchanger');
    assert.ok(m.short_name && m.short_name.length <= 15, 'short_name');
    assert.equal(m.start_url, '/');
    assert.equal(m.scope, '/');
    assert.equal(m.display, 'standalone');
    assert.equal(m.background_color, '#f4f5fb');
    assert.match(m.theme_color, /^#[0-9a-f]{6}$/);
    const purposes = m.icons.map((i) => `${i.sizes} ${i.purpose}`).sort();
    assert.deepEqual(purposes, ['192x192 any', '512x512 any', '512x512 maskable']);
    assert.deepEqual(
      { action: m.share_target.action, method: m.share_target.method, enctype: m.share_target.enctype },
      { action: '/share-target', method: 'POST', enctype: 'multipart/form-data' },
    );
    assert.deepEqual(m.share_target.params.files, [{ name: 'files', accept: ['*/*'] }]);
  });

  it('declares icons that exist as PNGs of their declared size', async () => {
    const m = JSON.parse(fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8')) as Manifest;
    const icons = [...m.icons, { src: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }];
    for (const icon of icons) {
      assert.equal(icon.type, 'image/png');
      const { width, height } = pngSize(fs.readFileSync(fileOf(icon.src)));
      assert.equal(`${width}x${height}`, icon.sizes, icon.src);
      const res = await fetch(`${t.base}${icon.src}`);
      assert.equal(res.status, 200, icon.src);
      assert.equal(res.headers.get('content-type'), 'image/png', icon.src);
    }
  });

  it('index.html links the manifest, the touch icon and the app meta tags', () => {
    const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
    assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/);
    assert.match(html, /<link rel="apple-touch-icon" href="\/icons\/apple-touch-icon\.png">/);
    assert.match(html, /<meta name="mobile-web-app-capable" content="yes">/);
    assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes">/);
    assert.match(html, /<meta name="apple-mobile-web-app-title" content="File Exchanger">/);
  });

  it('serves sw.js from the root with no-cache and a JavaScript type', async () => {
    const res = await fetch(`${t.base}/sw.js`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-cache');
    assert.match(res.headers.get('content-type') ?? '', /^(text|application)\/javascript\b/);
    // other files keep the default caching
    assert.notEqual((await fetch(`${t.base}/js/main.js`)).headers.get('cache-control'), 'no-cache');
  });

  it('a share target POST without the service worker redirects to the app', async () => {
    const form = new FormData();
    form.append('files', new Blob(['hello']), 'a.txt');
    form.append('title', 't');
    const res = await fetch(`${t.base}/share-target`, { method: 'POST', body: form, redirect: 'manual' });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/');
    await res.arrayBuffer();
  });

  it('a share target POST without the service worker does not read the body: 303, then the connection closes', async () => {
    const port = Number(new URL(t.base).port);
    const socket = net.connect(port, '127.0.0.1');
    socket.setNoDelay(true);
    let received = '';
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    socket.on('data', (d) => (received += d.toString('latin1')));
    socket.on('error', () => {}); // a reset after the answer is fine
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    // announces 1 GB, sends 64 KiB and then nothing: a server that drains the body would wait forever
    socket.write(
      'POST /share-target HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: 1000000000\r\n\r\n',
    );
    socket.write(Buffer.alloc(64 * 1024, 0x61));
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), 5000)));
    const outcome = await Promise.race([closed.then(() => 'closed' as const), timeout]);
    clearTimeout(timer);
    socket.destroy();
    assert.equal(outcome, 'closed', 'the server kept the connection open to read the body');
    assert.match(received, /^HTTP\/1\.1 303 /);
    assert.match(received, /\r\nlocation: \/\r\n/i);
  });

  it('share target POSTs without the service worker are rate limited', async () => {
    const limited = await makeTestApp({ rateLimits: { lookup: 2 } });
    try {
      const post = () => fetch(`${limited.base}/share-target`, { method: 'POST', body: new FormData(), redirect: 'manual' });
      assert.equal((await post()).status, 303);
      assert.equal((await post()).status, 303);
      assert.equal((await post()).status, 429);
    } finally {
      await limited.close();
    }
  });

  it('the CSP allows the manifest, the worker and images from this origin only', async () => {
    const csp = (await fetch(`${t.base}/`)).headers.get('content-security-policy') ?? '';
    const directives = new Map(csp.split(/;\s*/).map((d) => [d.split(' ')[0], d.split(' ').slice(1).join(' ')]));
    assert.equal(directives.get('manifest-src'), "'self'");
    assert.equal(directives.get('worker-src'), "'self'");
    assert.match(directives.get('img-src') ?? '', /^'self'( |$)/);
    assert.equal(directives.get('default-src'), "'self'");
  });
});

describe('service worker precache', () => {
  it('names only files that exist in public/', () => {
    const shell = shellList();
    assert.ok(shell.length > 0);
    assert.equal(new Set(shell).size, shell.length, 'duplicates');
    for (const url of shell) {
      assert.match(url, /^\//, url);
      assert.ok(fs.statSync(fileOf(url)).isFile(), url);
    }
  });

  it('holds the page, its styles, icons, manifest and every module main.js imports', () => {
    const shell = new Set(shellList());
    for (const url of ['/', '/index.html', '/styles.css', '/favicon.svg', '/manifest.webmanifest', '/vendor/qrcode.min.js']) {
      assert.ok(shell.has(url), url);
    }
    for (const icon of fs.readdirSync(path.join(publicDir, 'icons'))) assert.ok(shell.has(`/icons/${icon}`), icon);
    const seen = new Set<string>();
    const visit = (name: string) => {
      if (seen.has(name)) return;
      seen.add(name);
      const src = fs.readFileSync(path.join(publicDir, 'js', name), 'utf8');
      for (const m of src.matchAll(/\bfrom '\.\/([\w.-]+\.js)'/g)) visit(m[1]!);
    };
    visit('main.js');
    assert.ok(seen.size > 5);
    for (const name of seen) assert.ok(shell.has(`/js/${name}`), `/js/${name} is imported but not precached`);
  });

  it('VERSION changes with the shell files', () => {
    const version = swSource.match(/const VERSION = '([^']*)';/)?.[1];
    const expected = shellHash();
    assert.equal(version, expected, `a shell file changed: set VERSION in public/sw.js to '${expected}'`);
  });

  it('never handles API, downloads, signaling, Range or non-GET requests', () => {
    // the fetch handler bails out for these before any respondWith; the e2e tests check the behaviour
    const handler = swSource.slice(swSource.indexOf("addEventListener('fetch'"));
    const firstRespond = handler.indexOf("request.mode === 'navigate'");
    for (const guard of ["request.method !== 'GET'", "headers.has('range')", "startsWith('/api/')", "=== '/ws'"]) {
      const at = handler.indexOf(guard);
      assert.ok(at >= 0 && at < firstRespond, guard);
    }
  });
});

describe('network error text', () => {
  const withOnLine = (onLine: boolean | undefined, fn: () => void) => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: onLine === undefined ? undefined : { onLine }, configurable: true });
    try {
      fn();
    } finally {
      if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    }
  };
  const network = new ApiError(0, 'network', 'raw');

  it('says the device is offline only when the browser reports offline', () => {
    withOnLine(false, () => assert.match(friendlyError(network), /^You are offline\b/));
  });

  it('is neutral otherwise: the server may be restarting or a proxy may have cut the request', () => {
    for (const onLine of [true, undefined]) {
      withOnLine(onLine, () => assert.equal(friendlyError(network), 'Could not reach the server. Check your connection and try again.'));
    }
  });
});
