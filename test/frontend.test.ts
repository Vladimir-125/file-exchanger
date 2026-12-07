import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLimits, isRetryable, planChunks, uploadTransfer, xhrPutChunk } from '../public/js/upload.js';
import {
  CHUNK_BYTES,
  CREDIT_BYTES,
  decodeHeader,
  encodeHeader,
  folderSink,
  freeName,
  joinOutcome,
  memorySink,
  receiveFiles,
  RefusedError,
  SaveError,
  sendFiles,
  WINDOW_BYTES,
} from '../public/js/direct.js';
import { safeDisplayName } from '../public/js/fileName.js';

const publicDir = fileURLToPath(new URL('../public', import.meta.url));

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('planChunks splits a size into chunk ranges', () => {
  assert.deepEqual(planChunks(0, 10), []);
  assert.deepEqual(planChunks(25, 10), [
    { index: 0, start: 0, end: 10 },
    { index: 1, start: 10, end: 20 },
    { index: 2, start: 20, end: 25 },
  ]);
  assert.deepEqual(planChunks(20, 10).map((c) => c.end), [10, 20]);
});

test('checkLimits reports files over the configured limits', () => {
  const limits = { maxFileBytes: 10, maxFilesPerTransfer: 2, maxTransferBytes: 15 };
  const f = (size: number) => ({ name: 'a', size });
  assert.equal(checkLimits([f(5), f(5)], limits), null);
  assert.match(checkLimits([], limits) ?? '', /at least one/i);
  assert.match(checkLimits([f(1), f(1), f(1)], limits) ?? '', /up to 2 files/);
  assert.match(checkLimits([f(11)], limits) ?? '', /larger than/);
  assert.match(checkLimits([f(8), f(8)], limits) ?? '', /together/);
});

test('header encode/decode round-trips a non-ASCII name', () => {
  const meta = { name: 'тест.txt', size: 12, mime: 'text/plain' };
  const encoded = encodeHeader(meta);
  assert.equal(typeof encoded, 'string');
  assert.deepEqual(decodeHeader(encoded), meta);
  assert.deepEqual(decodeHeader(new TextEncoder().encode(encoded)), meta);
});

test('uploadTransfer retries a failed chunk with backoff, then completes', async () => {
  const calls: string[] = [];
  let chunkFailures = 0;
  const fakeFetch = async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (method === 'POST' && url === '/api/transfers') {
      assert.deepEqual(JSON.parse(String(init.body)), { files: [{ name: 'a.txt', size: 15, mime: 'text/plain' }] });
      return json(201, { transferId: 't1', uploadToken: 'tok', chunkBytes: 10, files: [{ fileId: 'f1', name: 'a.txt', size: 15 }] });
    }
    if (method === 'PUT') {
      assert.equal(new Headers(init.headers).get('x-upload-token'), 'tok');
      if (url.endsWith('/chunks/1') && chunkFailures < 2) {
        chunkFailures++;
        return json(500, { error: { code: 'internal', message: 'Internal server error' } });
      }
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' && url === '/api/transfers/t1/complete') {
      assert.deepEqual(JSON.parse(String(init.body)), { liveKey: 'K7PX3M', liveToken: 'lt' });
      return json(200, { key: 'ABCDEF', url: 'http://x/ABCDEF', expiresAt: 1, protected: false, files: [] });
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  const sleeps: number[] = [];
  const progress: [number, number][] = [];
  const file = new File(['0123456789abcde'], 'a.txt', { type: 'text/plain' });
  const ready = await uploadTransfer([file], {
    liveKey: 'K7PX3M',
    liveToken: 'lt',
    fetch: fakeFetch,
    sleep: async (ms: number) => void sleeps.push(ms),
    onProgress: (sent: number, total: number) => progress.push([sent, total]),
  });
  assert.equal(ready.key, 'ABCDEF');
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.deepEqual(calls, [
    'POST /api/transfers',
    'PUT /api/transfers/t1/files/f1/chunks/0',
    'PUT /api/transfers/t1/files/f1/chunks/1',
    'PUT /api/transfers/t1/files/f1/chunks/1',
    'PUT /api/transfers/t1/files/f1/chunks/1',
    'POST /api/transfers/t1/complete',
  ]);
  assert.deepEqual(progress.at(-1), [15, 15]);
});

test('uploadTransfer gives up after 3 retries and does not retry plain 4xx', async () => {
  const run = async (status: number, code: string) => {
    let puts = 0;
    const fakeFetch = async (url: string, init: RequestInit = {}) => {
      if (init.method === 'PUT') {
        puts++;
        return json(status, { error: { code, message: 'nope' } });
      }
      if (url === '/api/transfers') {
        return json(201, { transferId: 't', uploadToken: 'x', chunkBytes: 10, files: [{ fileId: 'f', name: 'a', size: 1 }] });
      }
      throw new Error('unexpected');
    };
    const sleeps: number[] = [];
    const err = await uploadTransfer([new File(['a'], 'a')], {
      fetch: fakeFetch,
      sleep: async (ms: number) => void sleeps.push(ms),
    }).catch((e: unknown) => e);
    return { puts, sleeps, err: err as { status: number; code: string } };
  };
  const server = await run(503, 'unavailable');
  assert.equal(server.puts, 4);
  assert.deepEqual(server.sleeps, [1000, 2000, 4000]);
  assert.equal(server.err.status, 503);

  const client = await run(403, 'bad_token');
  assert.equal(client.puts, 1);
  assert.equal(client.err.code, 'bad_token');

  const limited = await run(429, 'rate_limited');
  assert.equal(limited.puts, 4);
});

/** A fake server for one 1-byte file: complete answers 202 processing, then `statuses` in turn. */
function pollingFetch(statuses: (() => Response)[], calls: string[]) {
  return async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (method === 'POST' && url === '/api/transfers') {
      return json(201, { transferId: 't1', uploadToken: 'tok', chunkBytes: 10, files: [{ fileId: 'f1', name: 'a', size: 1 }] });
    }
    if (method === 'PUT') return new Response(null, { status: 204 });
    if (method === 'POST' && url === '/api/transfers/t1/complete') return json(202, { status: 'processing' });
    if (method === 'GET' && url === '/api/transfers/t1/status') {
      assert.equal(new Headers(init.headers).get('x-upload-token'), 'tok');
      const next = statuses.shift();
      if (!next) throw new Error('polled too often');
      return next();
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
}

test('uploadTransfer polls status after a 202 and tolerates network errors', async () => {
  const ready = { key: 'ABCDEF', url: 'http://x/ABCDEF', expiresAt: 1, protected: true, files: [] };
  const calls: string[] = [];
  const fakeFetch = pollingFetch(
    [
      () => {
        throw new TypeError('fetch failed');
      },
      () => json(503, { error: { code: 'unavailable', message: 'down' } }),
      () => json(200, { status: 'processing' }),
      () => json(200, { status: 'ready', ...ready }),
    ],
    calls,
  );
  const sleeps: number[] = [];
  let encrypting = 0;
  const result = await uploadTransfer([new File(['a'], 'a')], {
    password: 'pw',
    fetch: fakeFetch,
    sleep: async (ms: number) => void sleeps.push(ms),
    onEncrypting: () => encrypting++,
  });
  assert.deepEqual(result, ready);
  assert.ok(!('status' in result));
  assert.equal(encrypting, 1);
  assert.deepEqual(sleeps, [2000, 2000, 2000, 2000]);
  assert.equal(calls.filter((c) => c === 'GET /api/transfers/t1/status').length, 4);

  // pollMs sets the interval
  const sleeps2: number[] = [];
  await uploadTransfer([new File(['a'], 'a')], {
    fetch: pollingFetch([() => json(200, { status: 'ready', ...ready })], []),
    sleep: async (ms: number) => void sleeps2.push(ms),
    pollMs: 50,
  });
  assert.deepEqual(sleeps2, [50]);
});

test('uploadTransfer rejects with the failed status code', async () => {
  const lost = { code: 'upload_lost', message: 'The server restarted' };
  const err = (await uploadTransfer([new File(['a'], 'a')], {
    fetch: pollingFetch([() => json(200, { status: 'failed', error: lost })], []),
    sleep: async () => {},
  }).catch((e: unknown) => e)) as { name: string; status: number; code: string; message: string };
  assert.equal(err.name, 'ApiError');
  assert.equal(err.code, 'upload_lost');
  assert.equal(err.message, 'The server restarted');

  // 30 network errors in a row end the wait
  const down = Array.from({ length: 30 }, () => () => {
    throw new TypeError('fetch failed');
  });
  const gone = (await uploadTransfer([new File(['a'], 'a')], {
    fetch: pollingFetch(down, []),
    sleep: async () => {},
  }).catch((e: unknown) => e)) as { status: number; code: string };
  assert.equal(gone.code, 'network');
});

test('a join answer other than joined or busy falls back to the stored lookup', () => {
  assert.equal(joinOutcome({ type: 'joined' }), 'direct');
  assert.equal(joinOutcome({ type: 'busy' }), 'busy');
  // a rate-limited join must not block opening a stored transfer: HTTP decides
  assert.equal(joinOutcome({ type: 'error', code: 'rate_limited' }), 'stored');
  for (const type of ['not-live', 'not-found', 'closed']) assert.equal(joinOutcome({ type }), 'stored');
});

/** Runs xhrPutChunk against a fake XHR driven by `script(xhr)` after send. */
async function runXhr(script: (xhr: any) => void, stallMs: number) {
  class FakeXhr {
    timeout = 0;
    status = 200;
    responseText = '';
    upload: { onprogress: ((e: { loaded: number }) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    open() {}
    setRequestHeader() {}
    send() {
      queueMicrotask(() => script(this));
    }
  }
  const g = globalThis as { XMLHttpRequest?: unknown };
  const saved = g.XMLHttpRequest;
  g.XMLHttpRequest = FakeXhr;
  try {
    return await xhrPutChunk('/x', new Blob(['a']), 'tok', () => {}, stallMs).then(
      () => null,
      (e: unknown) => e,
    );
  } finally {
    g.XMLHttpRequest = saved;
  }
}

test('xhrPutChunk fails with a retryable timeout when no progress arrives', async () => {
  const err = await runXhr(() => {}, 30);
  assert.equal((err as { code: string }).code, 'timeout');
  assert.equal(isRetryable(err), true);
});

test('xhrPutChunk has no hard deadline: steady progress keeps a slow request alive', async () => {
  const err = await runXhr((xhr) => {
    let n = 0;
    const tick = setInterval(() => {
      xhr.upload.onprogress({ loaded: ++n });
      if (n === 12) {
        clearInterval(tick);
        xhr.onload();
      }
    }, 10); // 120 ms in total, four times the 30 ms stall limit
  }, 30);
  assert.equal(err, null);
});

/** Two fake data channels wired to each other, delivering messages asynchronously in order. */
function channelPair() {
  type Fake = {
    binaryType: string;
    bufferedAmount: number;
    bufferedAmountLowThreshold: number;
    onmessage: ((e: { data: unknown }) => void) | null;
    onclose: (() => void) | null;
    send(data: unknown): void;
    addEventListener(type: string, fn: () => void, opts?: unknown): void;
    removeEventListener(type: string, fn: () => void): void;
  };
  const make = (): Fake => ({
    binaryType: 'blob',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    onmessage: null,
    onclose: null,
    send() {},
    addEventListener() {},
    removeEventListener() {},
  });
  const a = make();
  const b = make();
  const wire = (from: Fake, to: Fake) => {
    from.send = (data) => {
      const copy = typeof data === 'string' ? data : new Uint8Array(data as ArrayBuffer).slice().buffer;
      queueMicrotask(() => to.onmessage?.({ data: copy }));
    };
  };
  wire(a, b);
  wire(b, a);
  return [a, b] as const;
}

test('sendFiles and receiveFiles move files over a data channel', async () => {
  const [tx, rx] = channelPair();
  const big = new Uint8Array(200 * 1024).map((_, i) => i % 251);
  const files = [new File([big], 'big.bin', { type: 'application/octet-stream' }), new File([], 'empty.txt')];
  const got: { name: string; size: number; blob?: Blob }[] = [];
  const done = receiveFiles(rx, { onFile: (f: { name: string; size: number; blob?: Blob }) => got.push(f) });
  await sendFiles(tx, files);
  await done;
  assert.equal(tx.bufferedAmountLowThreshold, 1024 * 1024);
  assert.deepEqual(got.map((f) => [f.name, f.size]), [['big.bin', big.length], ['empty.txt', 0]]);
  assert.deepEqual(new Uint8Array(await got[0]!.blob!.arrayBuffer()), big);
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Records every frame a fake channel receives: JSON for text, 'bin' for binary. */
function record(ch: { onmessage: ((e: { data: unknown }) => void) | null }) {
  const frames: unknown[] = [];
  ch.onmessage = (e) => frames.push(typeof e.data === 'string' ? JSON.parse(e.data) : 'bin');
  return frames;
}

test('the sender waits for ready before sending data', async () => {
  const [tx, rx] = channelPair();
  const seen: unknown[] = [];
  const realSend = tx.send;
  tx.send = (d: unknown) => {
    seen.push(typeof d === 'string' ? JSON.parse(d).t : 'bin');
    realSend(d);
  };
  const got: { name: string; blob?: Blob }[] = [];
  let readyAt = -1;
  const rxSend = rx.send;
  rx.send = (d: unknown) => {
    if (typeof d === 'string' && JSON.parse(d).t === 'ready') readyAt = seen.length;
    rxSend(d);
  };
  const done = receiveFiles(rx, {
    choose: async () => {
      await wait(20);
      return memorySink();
    },
    onFile: (f: { name: string; blob?: Blob }) => got.push(f),
  });
  let accepted = false;
  await sendFiles(tx, [new File(['hello'], 'a.txt')], undefined, () => (accepted = true));
  await done;
  assert.equal(readyAt, 1, 'only the manifest was sent before ready');
  assert.deepEqual(seen.slice(0, 1), ['manifest']);
  assert.ok(accepted);
  assert.equal(got[0]!.name, 'a.txt');
  assert.equal(await got[0]!.blob!.text(), 'hello');
});

test('the manifest tells the receiver the size of the largest file', async () => {
  const [tx, rx] = channelPair();
  let seen: unknown;
  const done = receiveFiles(rx, {
    choose: async (m: unknown) => {
      seen = m;
      return memorySink();
    },
  });
  await sendFiles(tx, [new File(['abc'], 'a'), new File(['hello'], 'b'), new File([], 'c')]);
  await done;
  assert.deepEqual(seen, { count: 3, total: 8, largest: 5 });
});

test('a refuse reaches the sender as RefusedError with its reason', async () => {
  const [tx, rx] = channelPair();
  const frames: unknown[] = [];
  const realSend = tx.send;
  tx.send = (d: unknown) => {
    frames.push(typeof d === 'string' ? JSON.parse(d).t : 'bin');
    realSend(d);
  };
  const rxResult = receiveFiles(rx, { choose: async () => ({ refuse: 'declined' }) }).then(
    () => null,
    (e: unknown) => e,
  );
  await assert.rejects(sendFiles(tx, [new File(['x'], 'x.txt')]), (e: unknown) => {
    assert.ok(e instanceof RefusedError);
    assert.equal((e as { reason: string }).reason, 'declined');
    return true;
  });
  const rxErr = await rxResult;
  assert.ok(rxErr instanceof RefusedError);
  assert.equal((rxErr as { reason: string }).reason, 'declined');
  assert.deepEqual(frames, ['manifest']);
});

test('the default receiver refuses more than 1 GB', async () => {
  const [tx, rx] = channelPair();
  const frames = record(tx);
  const done = receiveFiles(rx, {}).catch((e: unknown) => e);
  tx.send(JSON.stringify({ t: 'manifest', count: 1, total: 1024 ** 3 + 1 }));
  assert.ok((await done) instanceof RefusedError);
  await wait(5);
  assert.deepEqual(frames, [{ t: 'refuse', reason: 'too_large' }]);
});

test('the receiver fails when data exceeds the announced total', async () => {
  const [tx, rx] = channelPair();
  const rejected = assert.rejects(receiveFiles(rx, {}), /Unexpected file data/);
  tx.send(JSON.stringify({ t: 'manifest', count: 1, total: 4 }));
  await wait(5);
  tx.send(encodeHeader({ name: 'a.bin', size: 8, mime: '' }));
  tx.send(new Uint8Array(8).buffer);
  await rejected;
});

test('the receiver fails on data before ready', async () => {
  const [tx, rx] = channelPair();
  const rejected = assert.rejects(
    receiveFiles(rx, { choose: () => new Promise(() => {}) }), // never answers
    /before the transfer was accepted/,
  );
  tx.send(JSON.stringify({ t: 'manifest', count: 1, total: 4 }));
  tx.send(encodeHeader({ name: 'a.bin', size: 4, mime: '' }));
  tx.send(new Uint8Array(4).buffer);
  await rejected;
});

test('memorySink fails past its limit', async () => {
  const w = await memorySink(10).open({ name: 'a', size: 12, mime: '' });
  await w.write(new Uint8Array(6).buffer);
  await assert.rejects(w.write(new Uint8Array(6).buffer), /too_large/);
});

test('peer file names are cleaned', async () => {
  const [tx, rx] = channelPair();
  const got: { name: string }[] = [];
  const done = receiveFiles(rx, { choose: async () => memorySink(), onFile: (f: { name: string }) => got.push(f) });
  tx.onmessage = () => {};
  const evil = '../evil\u202Egpj.exe';
  tx.send(JSON.stringify({ t: 'manifest', count: 1, total: 1 }));
  await wait(5);
  tx.send(encodeHeader({ name: evil, size: 1, mime: '' }));
  tx.send(new Uint8Array(1).buffer);
  tx.send(JSON.stringify({ t: 'end' }));
  tx.send(JSON.stringify({ t: 'done' }));
  await done;
  assert.equal(got[0]!.name, safeDisplayName(evil));
  assert.ok(!got[0]!.name.includes('/') && !got[0]!.name.includes('\u202E'));
});

/** An in-memory directory handle: files map name -> bytes, committed on writable close. */
function fakeDir(existing: string[] = [], subdirs: string[] = []) {
  const files = new Map<string, Uint8Array>(existing.map((n) => [n, new Uint8Array()]));
  const writes: number[] = []; // byte length of every write call
  return {
    files,
    writes,
    async getFileHandle(name: string, opts?: { create?: boolean }) {
      if (subdirs.includes(name)) throw Object.assign(new Error('is a directory'), { name: 'TypeMismatchError' });
      if (!files.has(name)) {
        if (!opts?.create) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
        files.set(name, new Uint8Array());
      }
      return {
        async createWritable() {
          const parts: number[] = [];
          return {
            async write(d: ArrayBuffer | Uint8Array) {
              const bytes = d instanceof Uint8Array ? d : new Uint8Array(d);
              writes.push(bytes.byteLength);
              for (const b of bytes) parts.push(b);
            },
            async close() {
              files.set(name, new Uint8Array(parts));
            },
            async abort() {},
          };
        },
      };
    },
    async removeEntry(name: string) {
      files.delete(name);
    },
  };
}

test('folderSink never overwrites and removes a failed file', async () => {
  const dir = fakeDir(['a.txt']);
  const sink = folderSink(dir);
  const w1 = await sink.open({ name: 'a.txt', size: 1, mime: '' });
  await w1.write(new Uint8Array([1]).buffer);
  assert.deepEqual(await w1.close(), { savedAs: 'a (2).txt' });
  const w2 = await sink.open({ name: 'a.txt', size: 1, mime: '' });
  await w2.write(new Uint8Array([2]).buffer);
  assert.deepEqual(await w2.close(), { savedAs: 'a (3).txt' });
  const w3 = await sink.open({ name: 'b', size: 1, mime: '' });
  await w3.write(new Uint8Array([3]).buffer);
  await w3.abort();
  assert.deepEqual([...dir.files.keys()].sort(), ['a (2).txt', 'a (3).txt', 'a.txt']);
  assert.deepEqual([...dir.files.get('a (2).txt')!], [1]);
});

test('folderSink treats a subfolder with the same name as taken', async () => {
  const dir = fakeDir([], ['photos']);
  const w = await folderSink(dir).open({ name: 'photos', size: 1, mime: '' });
  await w.write(new Uint8Array([9]).buffer);
  assert.deepEqual(await w.close(), { savedAs: 'photos (2)' });
});

test('folderSink batches small frames into larger writes', async () => {
  const dir = fakeDir();
  const w = await folderSink(dir).open({ name: 'b.bin', size: 0, mime: '' });
  const data = new Uint8Array(40 * CHUNK_BYTES + 5).map((_, i) => i % 253);
  for (let at = 0; at < data.length; at += CHUNK_BYTES) await w.write(data.slice(at, at + CHUNK_BYTES).buffer);
  await w.close();
  assert.ok(dir.writes.length <= 3, `${dir.writes.length} writes`);
  assert.deepEqual(dir.files.get('b.bin'), data);
});

test('freeName numbers names without an extension', async () => {
  const taken = new Set(['a', 'a (2)']);
  assert.equal(await freeName('a', async (n) => taken.has(n)), 'a (3)');
});

test('a sink error through receiveFiles rejects and aborts the writer', async () => {
  const [tx, rx] = channelPair();
  const events: string[] = [];
  const inner = memorySink(10);
  const sink = {
    async open(meta: { name: string; size: number; mime: string }) {
      const w = await inner.open(meta);
      return {
        write: w.write,
        close: w.close,
        async abort() {
          events.push(`abort ${meta.name}`);
        },
      };
    },
  };
  const rejected = assert.rejects(receiveFiles(rx, { choose: async () => sink }), /too_large/);
  tx.send(JSON.stringify({ t: 'manifest', count: 1, total: 12 }));
  await wait(5);
  tx.send(encodeHeader({ name: 'a.bin', size: 12, mime: '' }));
  tx.send(new Uint8Array(6).buffer);
  tx.send(new Uint8Array(6).buffer);
  await rejected;
  await wait(5);
  assert.deepEqual(events, ['abort a.bin']);
});

test('a failing write is aborted even after end and the next header were handled', async () => {
  const [tx, rx] = channelPair();
  const dir = fakeDir();
  const real = folderSink(dir);
  const sink = {
    async open(meta: { name: string; size: number; mime: string }) {
      const w = await real.open(meta);
      return {
        async write() {
          await wait(5);
          throw new Error('disk full');
        },
        close: w.close,
        abort: w.abort,
      };
    },
  };
  const rejected = assert.rejects(receiveFiles(rx, { choose: async () => sink }), /disk full/);
  tx.send(JSON.stringify({ t: 'manifest', count: 2, total: 2 }));
  await wait(5);
  tx.send(encodeHeader({ name: 'a', size: 1, mime: '' }));
  tx.send(new Uint8Array(1).buffer);
  tx.send(JSON.stringify({ t: 'end' }));
  tx.send(encodeHeader({ name: 'b', size: 1, mime: '' }));
  await rejected;
  await wait(20);
  assert.deepEqual([...dir.files.keys()], [], 'the partial file was removed');
});

/** Wraps a channel pair to count binary bytes sent and bytes credited back; tracks the most in flight. */
function meter(tx: { send(d: unknown): void }, rx: { send(d: unknown): void }) {
  const m = { sent: 0, credited: 0, maxInFlight: 0, credits: 0 };
  const txSend = tx.send;
  tx.send = (d: unknown) => {
    if (typeof d !== 'string') {
      m.sent += (d as ArrayBuffer).byteLength;
      m.maxInFlight = Math.max(m.maxInFlight, m.sent - m.credited);
    }
    txSend(d);
  };
  const rxSend = rx.send;
  rx.send = (d: unknown) => {
    if (typeof d === 'string' && JSON.parse(d).t === 'credit') {
      m.credited += JSON.parse(d).bytes;
      m.credits++;
    }
    rxSend(d);
  };
  return m;
}

test('the sender pauses when the receiver stops crediting, and resumes on credit', async () => {
  const [tx, rx] = channelPair();
  const m = meter(tx, rx);
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const inner = memorySink(Infinity);
  const slow = {
    async open(meta: { name: string; size: number; mime: string }) {
      const w = await inner.open(meta);
      return { ...w, write: async (d: ArrayBuffer) => (await gate, w.write(d)) };
    },
  };
  const data = new Uint8Array(WINDOW_BYTES + 3 * CREDIT_BYTES + 12345).map((_, i) => (i * 7) % 251);
  const got: { blob?: Blob }[] = [];
  const done = receiveFiles(rx, { choose: async () => slow, onFile: (f: { blob?: Blob }) => got.push(f) });
  const sending = sendFiles(tx, [new File([data], 'big.bin')]);
  await wait(50);
  const stalled = m.sent;
  assert.ok(stalled >= WINDOW_BYTES, `sent ${stalled} before the window filled`);
  assert.ok(stalled <= WINDOW_BYTES + CHUNK_BYTES, `sent ${stalled}, more than the window`);
  await wait(30);
  assert.equal(m.sent, stalled, 'nothing more is sent without credit');
  open();
  await sending;
  await done;
  assert.ok(m.credits > 0);
  assert.ok(m.maxInFlight <= WINDOW_BYTES + CHUNK_BYTES, `max in flight ${m.maxInFlight}`);
  assert.equal(m.sent, data.length);
  assert.deepEqual(new Uint8Array(await got[0]!.blob!.arrayBuffer()), data);
});

test('a close while the sender waits for credit rejects', async () => {
  const [tx, rx] = channelPair();
  const listeners: (() => void)[] = [];
  tx.addEventListener = (type: string, fn: () => void) => void (type === 'close' && listeners.push(fn));
  const sink = { open: async () => ({ write: () => new Promise<void>(() => {}), close: async () => ({}), abort: async () => {} }) };
  void receiveFiles(rx, { choose: async () => sink }).catch(() => {});
  const sending = sendFiles(tx, [new File([new Uint8Array(WINDOW_BYTES + CREDIT_BYTES)], 'x')]);
  await wait(50);
  for (const fn of listeners) fn();
  await assert.rejects(sending, /connection closed/);
});

test('sink failures reject as SaveError, a closed channel does not', async () => {
  const [tx, rx] = channelPair();
  const broken = { open: async () => Promise.reject(Object.assign(new Error('no space'), { name: 'QuotaExceededError' })) };
  const rejected = receiveFiles(rx, { choose: async () => broken }).catch((e: unknown) => e);
  tx.send(JSON.stringify({ t: 'manifest', count: 1, total: 1 }));
  await wait(5);
  tx.send(encodeHeader({ name: 'a', size: 1, mime: '' }));
  const err = await rejected;
  assert.ok(err instanceof SaveError, String(err));
  assert.match((err as Error).message, /no space/);
  assert.equal(((err as Error).cause as Error).name, 'QuotaExceededError');

  const [tx2, rx2] = channelPair();
  const listeners: (() => void)[] = [];
  rx2.addEventListener = (type: string, fn: () => void) => void (type === 'close' && listeners.push(fn));
  const dropped = receiveFiles(rx2, {}).catch((e: unknown) => e);
  tx2.send(JSON.stringify({ t: 'manifest', count: 1, total: 1 }));
  await wait(5);
  for (const fn of listeners) fn();
  const closedErr = await dropped;
  assert.ok(!(closedErr instanceof SaveError));
  assert.match((closedErr as Error).message, /connection closed/);
});

test('public/index.html loads nothing from other origins', () => {
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const refs = [...html.matchAll(/\b(?:src|href)\s*=\s*["']?([^"'\s>]+)/gi)].map((m) => m[1]!);
  assert.ok(refs.length > 0);
  for (const ref of refs) assert.doesNotMatch(ref, /^(?:https?:)?\/\//i, ref);
  assert.doesNotMatch(html, /https?:\/\//i);
});

test('no file under public/ mentions send-anywhere', () => {
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      return e.isDirectory() ? walk(p) : [p];
    });
  for (const file of walk(publicDir)) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /send-anywhere/i, file);
  }
});
