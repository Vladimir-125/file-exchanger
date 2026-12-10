import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkLimits, formatBytes, isRetryable, uploadTransfer, xhrPutChunk } from '../public/js/upload.js';

type ApiError = Error & { status: number; code: string };
// api.js has no type declarations: load it untyped
const apiModule = '../public/js/api.js';
const { ApiError } = (await import(apiModule)) as { ApiError: new (status: number, code: string, message: string) => ApiError };

test('formatBytes picks a readable unit', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(50 * 1024), '50 KB');
  assert.equal(formatBytes(2000 * 1024 ** 2), '2.0 GB');
  assert.equal(formatBytes(5 * 1024 ** 4), '5.0 TB');
  assert.equal(formatBytes(2048 * 1024 ** 4), '2048 TB'); // no unit past TB
});

test('checkLimits names the limit in readable units', () => {
  const limits = { maxFileBytes: 2000 * 1024 ** 2, maxFilesPerTransfer: 20, maxTransferBytes: 4000 * 1024 ** 2 };
  assert.equal(checkLimits([{ name: 'a', size: 2000 * 1024 ** 2 + 1 }], limits), '"a" is larger than the 2.0 GB limit per file.');
});

test('isRetryable: network errors, 5xx, 408 and 429 only', () => {
  for (const status of [0, 408, 429, 500, 502, 503]) assert.equal(isRetryable(new ApiError(status, 'x', 'x')), true, String(status));
  for (const status of [400, 401, 403, 404, 409, 413]) assert.equal(isRetryable(new ApiError(status, 'x', 'x')), false, String(status));
  assert.equal(isRetryable(new Error('boom')), false);
  assert.equal(isRetryable(undefined), false);
});

/** Runs xhrPutChunk against a fake XHR that `script(xhr)` drives once the request is sent. */
async function runXhr(script: (xhr: any) => void) {
  const sent: { method?: string; url?: string; headers: Record<string, string>; body?: unknown } = { headers: {} };
  class FakeXhr {
    status = 0;
    responseText = '';
    upload: { onprogress: ((e: { loaded: number }) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    open(method: string, url: string) {
      Object.assign(sent, { method, url });
    }
    setRequestHeader(k: string, v: string) {
      sent.headers[k] = v;
    }
    send(body: unknown) {
      sent.body = body;
      queueMicrotask(() => script(this));
    }
  }
  const g = globalThis as { XMLHttpRequest?: unknown };
  const saved = g.XMLHttpRequest;
  g.XMLHttpRequest = FakeXhr;
  const progress: number[] = [];
  try {
    const result = await xhrPutChunk('/chunk', new Blob(['abc']), 'tok', (n) => progress.push(n), 1000).then(
      () => null,
      (e: unknown) => e,
    );
    return { result, sent, progress };
  } finally {
    g.XMLHttpRequest = saved;
  }
}

test('xhrPutChunk sends the token, reports progress and resolves on 2xx', async () => {
  const { result, sent, progress } = await runXhr((xhr) => {
    xhr.upload.onprogress({ loaded: 1 });
    xhr.upload.onprogress({ loaded: 3 });
    xhr.status = 204;
    xhr.onload();
  });
  assert.equal(result, null);
  assert.deepEqual([sent.method, sent.url, sent.headers], ['PUT', '/chunk', { 'x-upload-token': 'tok' }]);
  assert.ok(sent.body instanceof Blob);
  assert.deepEqual(progress, [1, 3]);
});

test('xhrPutChunk: a network error is retryable, a 4xx carries the server error code', async () => {
  const net = (await runXhr((xhr) => xhr.onerror())).result as ApiError;
  assert.ok(net instanceof ApiError);
  assert.equal(net.status, 0);
  assert.equal(net.code, 'network');
  assert.equal(isRetryable(net), true);

  const bad = (
    await runXhr((xhr) => {
      xhr.status = 413;
      xhr.responseText = JSON.stringify({ error: { code: 'chunk_too_large', message: 'Chunk 0 must be 3 bytes' } });
      xhr.onload();
    })
  ).result as ApiError;
  assert.equal(bad.status, 413);
  assert.equal(bad.code, 'chunk_too_large');
  assert.equal(bad.message, 'Chunk 0 must be 3 bytes');
  assert.equal(isRetryable(bad), false);

  const proxy = (
    await runXhr((xhr) => {
      xhr.status = 502;
      xhr.responseText = '<html>Bad gateway</html>';
      xhr.onload();
    })
  ).result as ApiError;
  assert.equal(proxy.status, 502);
  assert.equal(proxy.code, 'http_error');
  assert.equal(isRetryable(proxy), true);
});

test('uploadTransfer sends the password and live key only when given, and encodes ids in URLs', async () => {
  const calls: { url: string; body?: unknown }[] = [];
  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
    if (url === '/api/transfers') {
      return Response.json(
        { transferId: 'a/b', uploadToken: 't', chunkBytes: 10, files: [{ fileId: 'f?1', name: 'a', size: 1 }] },
        { status: 201 },
      );
    }
    if (url.endsWith('/complete')) return Response.json({ key: 'K', url: 'u', expiresAt: 1, protected: true, files: [] });
    return new Response(null, { status: 204 });
  };
  const file = new File(['x'], 'a');
  await uploadTransfer([file], { fetch: fetchImpl, password: 'pw', liveKey: 'ABCDEF', liveToken: 'lt' });
  assert.deepEqual(calls[0]!.body, { files: [{ name: 'a', size: 1 }], password: 'pw' });
  assert.equal(calls[1]!.url, '/api/transfers/a%2Fb/files/f%3F1/chunks/0');
  assert.deepEqual(calls[2]!.body, { liveKey: 'ABCDEF', liveToken: 'lt' });

  calls.length = 0;
  await uploadTransfer([file], { fetch: fetchImpl, liveKey: 'ABCDEF' }); // a key without its token is not sent
  assert.deepEqual(calls[0]!.body, { files: [{ name: 'a', size: 1 }] });
  assert.deepEqual(calls[2]!.body, {});
});
