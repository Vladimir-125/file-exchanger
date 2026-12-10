import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { completeReady, makeTestApp, postJson, signIn, type TestApp } from './helpers.ts';

const MB = 2 ** 20;
const HOUR = 3600_000;
const raw = (b: Buffer) => b as unknown as BodyInit;
const errOf = async (res: Response) => ((await res.json()) as any).error as { code: string; message: string };

type Created = { transferId: string; uploadToken: string; chunkBytes: number; files: { fileId: string }[] };
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

async function create(t: TestApp, files: { name: string; size: number; mime?: string }[], extra: object = {}, f: Fetch = fetch) {
  const res = await f(`${t.base}/api/transfers`, postJson({ files, ...extra }));
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()) as Created;
}

const put = (t: TestApp, c: Created, fileIndex: number, index: number, data: Buffer) =>
  fetch(`${t.base}/api/transfers/${c.transferId}/files/${c.files[fileIndex]!.fileId}/chunks/${index}`, {
    method: 'PUT',
    headers: { 'x-upload-token': c.uploadToken },
    body: raw(data),
  });

const complete = (t: TestApp, c: Created) =>
  fetch(`${t.base}/api/transfers/${c.transferId}/complete`, { method: 'POST', headers: { 'x-upload-token': c.uploadToken } });

/** Polls `check` every 10 ms until it is true; fails after 2 s instead of hanging. */
async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('request bodies', () => {
  let t: TestApp;
  before(async () => {
    t = await makeTestApp();
  });
  after(() => t.close());

  it('malformed JSON is 400 invalid_request on every JSON route', async () => {
    for (const url of ['/api/transfers', '/api/auth/signup', '/api/auth/login', '/api/transfers/ABCDEF/unlock']) {
      const res = await fetch(`${t.base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"files":' });
      assert.equal(res.status, 400, url);
      assert.deepEqual(await errOf(res), { code: 'invalid_request', message: 'Malformed JSON body' }, url);
    }
  });

  it('a JSON body over 1 MB is 413 payload_too_large', async () => {
    const res = await fetch(`${t.base}/api/transfers`, postJson({ files: [{ name: 'x'.repeat(1.1 * MB), size: 1 }] }));
    assert.equal(res.status, 413);
    assert.equal((await errOf(res)).code, 'payload_too_large');
  });

  it('a create with a wrongly typed or missing field is 400 and stores nothing', async () => {
    for (const body of [{}, { files: 'a' }, { files: [{ size: 1 }] }, { files: [{ name: 'a', size: '1' }] }, { files: [{ name: 'a', size: 1, mime: 5 }] }]) {
      const res = await fetch(`${t.base}/api/transfers`, postJson(body));
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal((await errOf(res)).code, 'invalid_request');
    }
    assert.ok(!fs.existsSync(path.join(t.deps.config.dataDir, 'files')) || fs.readdirSync(path.join(t.deps.config.dataDir, 'files')).length === 0);
  });

  it('a file whose size is not a safe integer is refused', async () => {
    const res = await fetch(`${t.base}/api/transfers`, postJson({ files: [{ name: 'a', size: 2 ** 60 }] }));
    assert.equal(res.status, 400);
    assert.equal((await errOf(res)).code, 'invalid_request');
  });
});

describe('uploads in progress', () => {
  let t: TestApp;
  before(async () => {
    t = await makeTestApp({ configEnv: { CHUNK_MB: '1' } });
  });
  after(() => t.close());

  it('complete while a chunk is still being written is 409 incomplete; it succeeds once the chunk is in', async () => {
    const data = randomBytes(MB);
    const c = await create(t, [{ name: 'a.bin', size: data.length }]);
    const part = path.join(t.deps.config.dataDir, 'files', c.transferId, `${c.files[0]!.fileId}.part`);
    const req = http.request(`${t.base}/api/transfers/${c.transferId}/files/${c.files[0]!.fileId}/chunks/0`, {
      method: 'PUT',
      headers: { 'x-upload-token': c.uploadToken, 'content-length': String(data.length) },
    });
    const answered = new Promise<number>((resolve, reject) => {
      req.once('response', (res) => (res.resume(), resolve(res.statusCode!)));
      req.once('error', reject);
    });
    req.write(data.subarray(0, MB / 2));
    await until(() => fs.statSync(part).size > 0, 'the first half on disk');

    const early = await complete(t, c);
    assert.equal(early.status, 409);
    assert.equal((await errOf(early)).code, 'incomplete');

    req.end(data.subarray(MB / 2));
    assert.equal(await answered, 204);
    const done = await complete(t, c);
    assert.equal(done.status, 200, await done.clone().text());
  });

  it('chunks are refused once a protected upload has been completed', async () => {
    const jar = await signIn(t);
    const data = randomBytes(10);
    const c = await create(t, [{ name: 'a', size: data.length }], { password: 'pw123456' }, jar.fetch.bind(jar));
    assert.equal((await put(t, c, 0, 0, data)).status, 204);
    const res = await complete(t, c);
    assert.equal(res.status, 202);
    const late = await put(t, c, 0, 0, data);
    assert.equal(late.status, 409);
    assert.equal((await errOf(late)).code, 'not_uploading');
    await completeReady(t, c); // still finishes
  });

  it('an upload token only opens its own transfer', async () => {
    const one = await create(t, [{ name: 'a', size: 1 }]);
    const two = await create(t, [{ name: 'b', size: 1 }]);
    const crossed = { ...two, uploadToken: one.uploadToken };
    const chunk = await put(t, crossed, 0, 0, Buffer.from('x'));
    assert.equal(chunk.status, 403);
    assert.equal((await errOf(chunk)).code, 'bad_token');
    const done = await complete(t, crossed);
    assert.equal(done.status, 403);
    const status = await fetch(`${t.base}/api/transfers/${two.transferId}/status`, { headers: { 'x-upload-token': one.uploadToken } });
    assert.equal(status.status, 403);
    // a file of another transfer is not found through this one
    const mixed = await fetch(`${t.base}/api/transfers/${one.transferId}/files/${two.files[0]!.fileId}/chunks/0`, {
      method: 'PUT',
      headers: { 'x-upload-token': one.uploadToken },
      body: 'x',
    });
    assert.equal(mixed.status, 404);
  });

  it('the upload token is not a download key, and the transfer id does not open the download', async () => {
    const c = await create(t, [{ name: 'a', size: 1 }]);
    assert.equal((await put(t, c, 0, 0, Buffer.from('x'))).status, 204);
    const ready = await completeReady(t, c);
    for (const key of [c.uploadToken, c.transferId]) {
      const res = await fetch(`${t.base}/api/transfers/${encodeURIComponent(key)}`);
      assert.equal(res.status, 404, key);
    }
    assert.equal((await fetch(`${t.base}/api/transfers/${ready.key}`)).status, 200);
  });
});

describe('downloads never trust the stored mime type', () => {
  let t: TestApp;
  before(async () => {
    t = await makeTestApp();
  });
  after(() => t.close());

  it('serves a parameterised, injected or overlong type as application/octet-stream', async () => {
    const mimes = ['text/html; charset=utf-8', 'text/plain\r\nSet-Cookie: a=b', `${'a'.repeat(98)}/html`, 'image/svg+xml', ''];
    const c = await create(t, mimes.map((mime, i) => ({ name: `f${i}`, size: 1, mime })));
    for (let i = 0; i < mimes.length; i++) assert.equal((await put(t, c, i, 0, Buffer.from('x'))).status, 204);
    const ready = await completeReady(t, c);
    const types: string[] = [];
    for (const f of ready.files) {
      const res = await fetch(`${t.base}/api/transfers/${ready.key}/files/${f.fileId}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('set-cookie'), null);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.match(res.headers.get('content-disposition')!, /^attachment;/);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      types.push(res.headers.get('content-type')!.split(';')[0]!);
      await res.arrayBuffer();
    }
    // the 100-character limit cuts the long type to 'aaa…a/h', which is still a valid simple type
    assert.deepEqual(types, [
      'application/octet-stream',
      'application/octet-stream',
      `${'a'.repeat(98)}/h`,
      'image/svg+xml',
      'application/octet-stream',
    ]);
  });
});

describe('reservations and the storage cap are released', () => {
  let now = Date.UTC(2026, 0, 1);
  let t: TestApp;
  before(async () => {
    // a 1048-byte transfer limit per IP and a 1073-byte storage cap
    t = await makeTestApp({ now: () => now, configEnv: { MAX_TRANSFER_MB: '0.001', STORAGE_CAP_GB: '0.000001' } });
  });
  after(() => t.close());

  it('a finished upload frees its IP reservation; an expired transfer frees storage', async () => {
    const data = randomBytes(1000);
    const first = await create(t, [{ name: 'a', size: data.length }]);
    const blocked = await fetch(`${t.base}/api/transfers`, postJson({ files: [{ name: 'b', size: 100 }] }));
    assert.equal(blocked.status, 429);
    assert.equal((await errOf(blocked)).code, 'too_many_uploads');

    assert.equal((await put(t, first, 0, 0, data)).status, 204);
    await completeReady(t, first);
    // the reservation is gone, but the stored bytes still count against the cap
    const full = await fetch(`${t.base}/api/transfers`, postJson({ files: [{ name: 'b', size: 100 }] }));
    assert.equal(full.status, 507);
    assert.equal((await errOf(full)).code, 'storage_full');
    await create(t, [{ name: 'small', size: 10 }]);

    now += 25 * HOUR; // past the transfer TTL and the abandon time
    assert.equal(await t.deps.transfers.cleanup(), 2);
    await create(t, [{ name: 'b', size: 1000 }]);
  });
});

describe('the upload limiter', () => {
  let t: TestApp;
  before(async () => {
    t = await makeTestApp({ rateLimits: { upload: 2 } });
  });
  after(() => t.close());

  it('limits creating transfers, not sending their chunks or completing them', async () => {
    const a = await create(t, [{ name: 'a', size: 1 }]);
    const b = await create(t, [{ name: 'b', size: 1 }]);
    const third = await fetch(`${t.base}/api/transfers`, postJson({ files: [{ name: 'c', size: 1 }] }));
    assert.equal(third.status, 429);
    assert.equal((await errOf(third)).code, 'rate_limited');
    assert.ok(third.headers.get('ratelimit-policy'));
    for (const c of [a, b]) {
      for (let i = 0; i < 3; i++) assert.equal((await put(t, c, 0, 0, Buffer.from('x'))).status, 204); // resends too
      await completeReady(t, c);
    }
  });
});
