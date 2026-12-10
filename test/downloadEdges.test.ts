import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { sealGrant } from '../src/lib/crypto.ts';
import { completeReady, makeTestApp, postJson, quietly, signIn, type CookieJar, type Ready, type TestApp } from './helpers.ts';

const HOUR = 3600_000;
const raw = (b: Buffer) => b as unknown as BodyInit;
const errCode = async (res: Response) => ((await res.json()) as any).error.code as string;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Uploads single-chunk files and completes the transfer. */
async function share(t: TestApp, files: { name: string; data: Buffer }[], opts: { password?: string; f?: Fetch } = {}) {
  const res = await (opts.f ?? fetch)(
    `${t.base}/api/transfers`,
    postJson({ files: files.map((u) => ({ name: u.name, size: u.data.length })), password: opts.password }),
  );
  assert.equal(res.status, 201, await res.clone().text());
  const c = (await res.json()) as { transferId: string; uploadToken: string; files: { fileId: string }[] };
  for (const [i, u] of files.entries()) {
    if (u.data.length === 0) continue;
    const put = await fetch(`${t.base}/api/transfers/${c.transferId}/files/${c.files[i]!.fileId}/chunks/0`, {
      method: 'PUT',
      headers: { 'x-upload-token': c.uploadToken },
      body: raw(u.data),
    });
    assert.equal(put.status, 204);
  }
  return { transferId: c.transferId, ready: await completeReady(t, c) };
}

describe('protected downloads', () => {
  let t: TestApp;
  let jar: CookieJar;
  let r: Ready;
  let transferId: string;
  const data = randomBytes(5000);
  before(async () => {
    t = await makeTestApp();
    jar = await signIn(t);
    ({ ready: r, transferId } = await share(t, [{ name: 'secret.bin', data }], { password: 'pw123456', f: jar.fetch.bind(jar) }));
  });
  after(() => t.close());

  const fileUrl = (grant?: string) =>
    `${t.base}/api/transfers/${r.key}/files/${r.files[0]!.fileId}${grant === undefined ? '' : `?grant=${encodeURIComponent(grant)}`}`;
  const zipUrl = (grant?: string) => `${t.base}/api/transfers/${r.key}/zip${grant === undefined ? '' : `?grant=${encodeURIComponent(grant)}`}`;
  const unlock = async () =>
    ((await (await fetch(`${t.base}/api/transfers/${r.key}/unlock`, postJson({ password: 'pw123456' }))).json()) as { grant: string }).grant;

  it('HEAD needs a grant too, and then sends no length for the decrypted stream', async () => {
    for (const url of [fileUrl(), zipUrl()]) {
      const res = await fetch(url, { method: 'HEAD' });
      assert.equal(res.status, 401, url);
    }
    const grant = await unlock();
    const file = await fetch(fileUrl(grant), { method: 'HEAD' });
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-length'), null);
    assert.match(file.headers.get('content-disposition')!, /secret\.bin/);
    assert.equal((await fetch(zipUrl(grant), { method: 'HEAD' })).status, 200);
  });

  it('garbage grants and grants sealed with another secret open nothing', async () => {
    const foreign = sealGrant({ transferId, fileKey: randomBytes(32), exp: Date.now() + HOUR }, Buffer.alloc(32, 7));
    const expiredShape = sealGrant({ transferId, fileKey: randomBytes(32), exp: Date.now() - 1 }, t.deps.config.appSecret);
    for (const grant of ['', 'x', 'A'.repeat(200), foreign, expiredShape]) {
      for (const url of [fileUrl(grant), zipUrl(grant)]) {
        const res = await fetch(url);
        assert.equal(res.status, 401, `${grant.slice(0, 10)} ${url}`);
        assert.equal(await errCode(res), 'password_required');
      }
      const meta = (await (await fetch(`${t.base}/api/transfers/${r.key}?grant=${encodeURIComponent(grant)}`)).json()) as any;
      assert.equal(meta.files, null);
      assert.equal(meta.protected, true);
    }
  });

  it('a grant sealed with the server secret but the wrong file key cannot decrypt the file', async () => {
    const forged = sealGrant({ transferId, fileKey: randomBytes(32), exp: Date.now() + HOUR }, t.deps.config.appSecret);
    const logged = await quietly(async () => {
      const res = await fetch(fileUrl(forged));
      assert.equal(res.status, 200); // the headers go out before the tag is checked at the end
      await assert.rejects(res.arrayBuffer()); // but the body never completes
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(logged.length, 1);
    const ok = await fetch(fileUrl(await unlock()));
    assert.ok(Buffer.from(await ok.arrayBuffer()).equals(data));
  });
});

describe('password guessing', () => {
  let t: TestApp;
  before(async () => {
    t = await makeTestApp({ rateLimits: { miss: 3 } });
  });
  after(() => t.close());

  it('wrong passwords use up the miss budget, so guessing stops even on a real key', async () => {
    const jar = await signIn(t);
    const { ready } = await share(t, [{ name: 'a', data: Buffer.from('a') }], { password: 'pw123456', f: jar.fetch.bind(jar) });
    const unlock = (password: string) => fetch(`${t.base}/api/transfers/${ready.key}/unlock`, postJson({ password }));
    for (let i = 0; i < 3; i++) {
      const res = await unlock(`guess${i}`);
      assert.equal(res.status, 401);
      assert.equal(await errCode(res), 'wrong_password');
    }
    const blocked = await unlock('pw123456');
    assert.equal(blocked.status, 429);
    assert.equal(await errCode(blocked), 'rate_limited');
  });
});

describe('files missing on disk', () => {
  let t: TestApp;
  before(async () => {
    t = await makeTestApp();
  });
  after(() => t.close());

  it('a single file is 404; a zip that reaches it fails instead of ending cleanly', async () => {
    const { ready, transferId } = await share(t, [
      { name: 'first', data: randomBytes(1000) },
      { name: 'gone', data: randomBytes(1000) },
    ]);
    fs.rmSync(path.join(t.deps.config.dataDir, 'files', transferId, ready.files[1]!.fileId));

    const file = await fetch(`${t.base}/api/transfers/${ready.key}/files/${ready.files[1]!.fileId}`);
    assert.equal(file.status, 404);
    assert.equal(await errCode(file), 'not_found');
    const head = await fetch(`${t.base}/api/transfers/${ready.key}/files/${ready.files[1]!.fileId}`, { method: 'HEAD' });
    assert.equal(head.status, 200); // HEAD opens nothing, so it cannot notice

    const logged = await quietly(async () => {
      const zip = await fetch(`${t.base}/api/transfers/${ready.key}/zip`);
      assert.equal(zip.status, 200);
      await assert.rejects(zip.arrayBuffer());
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(logged.length, 1);
    assert.match(String(logged[0]![0]), /download failed .*zip.*File not found/);

    const other = await fetch(`${t.base}/api/transfers/${ready.key}/files/${ready.files[0]!.fileId}`);
    assert.equal(other.status, 200); // the rest of the transfer still downloads
    await other.arrayBuffer();
  });
});

describe('owner list and expiry', () => {
  let now = Date.UTC(2026, 0, 1);
  let t: TestApp;
  before(async () => {
    t = await makeTestApp({ now: () => now });
  });
  after(() => t.close());

  it('expired transfers leave the list and cannot be deleted, even before cleanup', async () => {
    const jar = await signIn(t);
    const f = jar.fetch.bind(jar);
    const { ready: old } = await share(t, [{ name: 'old', data: Buffer.from('o') }], { f });
    now += 12 * HOUR;
    const { ready: fresh } = await share(t, [{ name: 'fresh', data: Buffer.from('f') }], { f });
    const keys = async () => ((await (await f(`${t.base}/api/me/transfers`)).json()) as { transfers: Ready[] }).transfers.map((x) => x.key);
    assert.deepEqual(await keys(), [fresh.key, old.key]);

    now += 12 * HOUR; // `old` is exactly 24 h old: expired
    assert.deepEqual(await keys(), [fresh.key]);
    const del = await f(`${t.base}/api/transfers/${old.key}`, { method: 'DELETE' });
    assert.equal(del.status, 404);
    assert.equal((await fetch(`${t.base}/api/transfers/${old.key}`)).status, 404);
    assert.equal((await fetch(`${t.base}/api/transfers/${fresh.key}`)).status, 200);
  });
});
