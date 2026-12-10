import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { emailTokens } from '../src/db/schema.ts';
import { cookieJar, makeTestApp, postJson, quietly, signIn, type TestApp } from './helpers.ts';

const creds = { name: 'Ann', email: 'ann@example.com', password: 'correct horse' };

describe('accounts', () => {
  let t: TestApp;
  const jar = cookieJar();
  let confirmToken = '';

  before(async () => {
    t = await makeTestApp();
  });
  after(() => t.close());

  it('signup sends one confirmation mail', async () => {
    const res = await fetch(`${t.base}/api/auth/signup`, postJson(creds));
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(t.mail.length, 1);
    assert.equal(t.mail[0].to, 'ann@example.com');
    const m = t.mail[0].text.match(/\/confirm\/([A-Za-z0-9_-]{43})(?!\S)/);
    assert.ok(m, 'mail has a 43-char confirm link');
    assert.ok(t.mail[0].text.includes(`${t.base}/confirm/`));
    confirmToken = m[1];
  });

  it('without BASE_URL the link uses the Host header, never X-Forwarded-Host', async () => {
    const res = await fetch(`${t.base}/api/auth/signup`, {
      ...postJson({ ...creds, email: 'xfh@example.com' }),
      headers: { 'content-type': 'application/json', 'x-forwarded-host': 'evil.example' },
    });
    assert.equal(res.status, 202);
    const text = t.mail.pop()!.text;
    assert.ok(text.includes(`${t.base}/confirm/`));
    assert.ok(!text.includes('evil.example'));
  });

  it('signup again while unconfirmed re-sends the link', async () => {
    const res = await fetch(`${t.base}/api/auth/signup`, postJson(creds));
    assert.equal(res.status, 202);
    assert.equal(t.mail.length, 2);
    confirmToken = tokenOf(t.mail[1]); // the older link stays valid too
  });

  it('login before confirm is 403', async () => {
    const res = await fetch(`${t.base}/api/auth/login`, postJson(creds));
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as any).error.code, 'email_unconfirmed');
  });

  it('GET /confirm/<token> serves the page and confirms nothing', async () => {
    const res = await fetch(`${t.base}/confirm/${confirmToken}`, { redirect: 'manual' });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<title>File Exchanger<\/title>/);
    const login = await fetch(`${t.base}/api/auth/login`, postJson(creds));
    assert.equal(login.status, 403);
    assert.equal(((await login.json()) as any).error.code, 'email_unconfirmed');
  });

  it('POST /api/auth/confirm with the wrong password is 401 wrong_password and the link still works', async () => {
    const bad = await jar.fetch(`${t.base}/api/auth/confirm`, postJson({ token: confirmToken, password: 'nope nope' }));
    assert.equal(bad.status, 401);
    assert.equal(((await bad.json()) as any).error.code, 'wrong_password');
    const res = await jar.fetch(`${t.base}/api/auth/confirm`, postJson({ token: confirmToken, password: creds.password }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { user: { id: 1, name: 'Ann', email: 'ann@example.com' } });
    assert.match(res.headers.get('set-cookie') ?? '', /fx_sid=/);
    const me = await jar.fetch(`${t.base}/api/me`);
    assert.deepEqual(await me.json(), { user: { id: 1, name: 'Ann', email: 'ann@example.com' } });
  });

  it('a used link is 404 invalid_token', async () => {
    const res = await fetch(`${t.base}/api/auth/confirm`, postJson({ token: confirmToken, password: creds.password }));
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as any).error.code, 'invalid_token');
  });

  it('wrong password is 401', async () => {
    const res = await fetch(`${t.base}/api/auth/login`, postJson({ ...creds, password: 'nope nope' }));
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as any).error.code, 'invalid_credentials');
  });

  it('signup with a confirmed email is 202 and sends nothing', async () => {
    const before = t.mail.length;
    const res = await fetch(`${t.base}/api/auth/signup`, postJson(creds));
    assert.equal(res.status, 202);
    assert.equal(t.mail.length, before);
  });

  it('login works and logout clears the session', async () => {
    const j = cookieJar();
    const login = await j.fetch(`${t.base}/api/auth/login`, postJson(creds));
    assert.equal(login.status, 200);
    assert.equal(((await login.json()) as any).user.email, 'ann@example.com');
    assert.equal(((await (await j.fetch(`${t.base}/api/me`)).json()) as any).user.name, 'Ann');
    assert.equal((await j.fetch(`${t.base}/api/auth/logout`, { method: 'POST' })).status, 204);
    assert.deepEqual(await (await j.fetch(`${t.base}/api/me`)).json(), { user: null });
  });

  it('rejects invalid input with 400', async () => {
    const short = await fetch(`${t.base}/api/auth/signup`, postJson({ ...creds, password: 'short' }));
    assert.equal(short.status, 400);
    assert.equal(((await short.json()) as any).error.code, 'invalid_request');
    const empty = await fetch(`${t.base}/api/auth/login`, { method: 'POST' });
    assert.equal(empty.status, 400);
    assert.equal(((await empty.json()) as any).error.code, 'invalid_request');
    const bad = await fetch(`${t.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{nope',
    });
    assert.equal(bad.status, 400);
  });

  it('serves config and the SPA page', async () => {
    const cfg = (await (await fetch(`${t.base}/api/config`)).json()) as any;
    assert.equal(cfg.keyLength, 6);
    assert.ok(Array.isArray(cfg.iceServers));
    const page = await fetch(`${t.base}/K7PX3M`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>File Exchanger<\/title>/);
  });
});

const tokenOf = (m: { text: string }) => m.text.match(/\/confirm\/([A-Za-z0-9_-]{43})/)![1];

describe('account edge cases', () => {
  const confirmWith = (t: TestApp, token: string, password: string, j = cookieJar()) =>
    j.fetch(`${t.base}/api/auth/confirm`, postJson({ token, password }));

  it('signing up again keeps the older link', async () => {
    const t = await makeTestApp();
    try {
      const email = 'bob@example.com';
      await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'Bob', email, password: 'p1-aaaaaaa' }));
      await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'Bobby', email, password: 'p2-bbbbbbb' }));
      assert.equal(t.mail.length, 2);
      const [first, second] = t.mail.map(tokenOf);
      assert.equal((await confirmWith(t, first, 'p2-bbbbbbb')).status, 401);
      assert.equal((await confirmWith(t, second, 'p1-aaaaaaa')).status, 401);
      assert.equal((await confirmWith(t, first, 'p1-aaaaaaa')).status, 200);
      assert.equal((await confirmWith(t, second, 'p2-bbbbbbb')).status, 404);
      const a = await fetch(`${t.base}/api/auth/login`, postJson({ email, password: 'p1-aaaaaaa' }));
      assert.equal(a.status, 200);
      assert.equal(((await a.json()) as any).user.name, 'Bob');
      const b = await fetch(`${t.base}/api/auth/login`, postJson({ email, password: 'p2-bbbbbbb' }));
      assert.equal(b.status, 401);
    } finally {
      await t.close();
    }
  });

  it("a stranger's signup cannot be confirmed with the owner's password", async () => {
    const t = await makeTestApp();
    try {
      const email = 'owner@example.com';
      await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'Stranger', email, password: 'stranger-pass' }));
      const res = await confirmWith(t, tokenOf(t.mail[0]), 'owner-pass-1');
      assert.equal(res.status, 401);
      assert.equal(((await res.json()) as any).error.code, 'wrong_password');
    } finally {
      await t.close();
    }
  });

  it('the mail says to ignore it if you did not sign up', async () => {
    const t = await makeTestApp();
    try {
      await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'Cy', email: 'cy@example.com', password: 'password1' }));
      assert.ok(t.mail[0].text.includes('If you did not sign up, ignore this message.'));
      assert.ok(t.mail[0].text.includes('You will be asked for the password you chose when signing up.'));
    } finally {
      await t.close();
    }
  });

  it('an unknown or expired link is 404 invalid_token', async () => {
    let now = 1_700_000_000_000;
    const t = await makeTestApp({ now: () => now });
    try {
      await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'Di', email: 'di@example.com', password: 'password1' }));
      const unknown = await confirmWith(t, 'x'.repeat(43), 'password1');
      assert.equal(unknown.status, 404);
      assert.equal(((await unknown.json()) as any).error.code, 'invalid_token');
      now += 24 * 3600_000 + 1;
      const res = await confirmWith(t, tokenOf(t.mail[0]), 'password1');
      assert.equal(res.status, 404);
      assert.equal(((await res.json()) as any).error.code, 'invalid_token');
    } finally {
      await t.close();
    }
  });

  it('cleanup removes expired confirmation tokens', async () => {
    let now = 1_700_000_000_000;
    const t = await makeTestApp({ now: () => now });
    try {
      await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'Di', email: 'di@example.com', password: 'password1' }));
      assert.equal(t.deps.db.select().from(emailTokens).all().length, 1);
      await t.deps.transfers.cleanup();
      assert.equal(t.deps.db.select().from(emailTokens).all().length, 1, 'a live token stays');
      now += 24 * 3600_000 + 1;
      await t.deps.transfers.cleanup();
      assert.equal(t.deps.db.select().from(emailTokens).all().length, 0);
    } finally {
      await t.close();
    }
  });

  it('login with an unknown email is 401', async () => {
    const t = await makeTestApp();
    try {
      const res = await fetch(`${t.base}/api/auth/login`, postJson({ email: 'ghost@example.com', password: 'password1' }));
      assert.equal(res.status, 401);
      assert.equal(((await res.json()) as any).error.code, 'invalid_credentials');
    } finally {
      await t.close();
    }
  });

  it('login issues a new session id', async () => {
    const t = await makeTestApp();
    try {
      const body = { email: 'ed@example.com', password: 'password1' };
      const jar = await signIn(t, body.email);
      const sid = () => jar.cookie('fx_sid');
      const before = sid();
      assert.ok(before);
      await jar.fetch(`${t.base}/api/auth/logout`, { method: 'POST' });
      // pre-login session that is not authenticated
      await jar.fetch(`${t.base}/api/auth/login`, postJson(body));
      assert.notEqual(sid(), before);
      const mid = sid();
      await jar.fetch(`${t.base}/api/auth/login`, postJson(body));
      assert.notEqual(sid(), mid);
    } finally {
      await t.close();
    }
  });

  it('pages and API responses carry the security headers', async () => {
    const csp =
      "default-src 'self'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; manifest-src 'self'; " +
      "worker-src 'self'; frame-ancestors 'none'; " +
      "base-uri 'none'; form-action 'self'; object-src 'none'";
    const t = await makeTestApp();
    try {
      for (const url of [`${t.base}/`, `${t.base}/K7PX3M`, `${t.base}/api/config`, `${t.base}/api/nope`]) {
        const res = await fetch(url);
        assert.equal(res.headers.get('content-security-policy'), csp, url);
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer', url);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff', url);
      }
    } finally {
      await t.close();
    }
  });

  it('unknown /api paths are a JSON 404; /confirm/x is the SPA page', async () => {
    const t = await makeTestApp();
    try {
      const nope = await fetch(`${t.base}/api/nope`);
      assert.equal(nope.status, 404);
      assert.equal(((await nope.json()) as any).error.code, 'not_found');
      const c = await fetch(`${t.base}/confirm/x`, { redirect: 'manual' });
      assert.equal(c.status, 200);
      assert.match(await c.text(), /<title>File Exchanger<\/title>/);
      const me = await fetch(`${t.base}/api/me`);
      assert.equal(me.status, 200);
      assert.deepEqual(await me.json(), { user: null });
    } finally {
      await t.close();
    }
  });

  it('a malformed percent-escape serves the confirm page, 404s a key path and is a JSON 400 under /api', async () => {
    const t = await makeTestApp();
    try {
      const logged = await quietly(async () => {
        const c = await fetch(`${t.base}/confirm/%E0%A4%A`, { redirect: 'manual' });
        assert.equal(c.status, 200);
        assert.match(await c.text(), /<title>File Exchanger<\/title>/);
        // like any other path that is not a key
        const k = await fetch(`${t.base}/%E0%A4%A`, { redirect: 'manual' });
        assert.equal(k.status, 404);
        await k.arrayBuffer();
        const api = await fetch(`${t.base}/api/transfers/%E0%A4%A`);
        assert.equal(api.status, 400);
        assert.deepEqual(await api.json(), { error: { code: 'invalid_request', message: 'Malformed URL' } });
      });
      assert.deepEqual(logged, [], 'nothing is logged');
    } finally {
      await t.close();
    }
  });
});

describe('signup mail failures', () => {
  it('a failing mailer still yields 202', async () => {
    const t = await makeTestApp();
    const orig = console.error;
    console.error = () => {};
    try {
      t.deps.mailer.send = async () => {
        throw new Error('smtp down');
      };
      const res = await fetch(
        `${t.base}/api/auth/signup`,
        postJson({ name: 'Fy', email: 'fy@example.com', password: 'password1' }),
      );
      assert.equal(res.status, 202);
    } finally {
      console.error = orig;
      await t.close();
    }
  });
});

describe('rate limits', () => {
  it('confirm is rate limited with the auth limiter', async () => {
    const t = await makeTestApp({ rateLimits: { auth: 2 } });
    try {
      const post = () =>
        fetch(`${t.base}/api/auth/confirm`, postJson({ token: 'x'.repeat(43), password: 'whatever1' }));
      assert.equal((await post()).status, 404);
      assert.equal((await post()).status, 404);
      const res = await post();
      assert.equal(res.status, 429);
      assert.equal(((await res.json()) as any).error.code, 'rate_limited');
    } finally {
      await t.close();
    }
  });

  it('answers 429 in the JSON error shape', async () => {
    const t = await makeTestApp({ rateLimits: { auth: 2 } });
    try {
      for (let i = 0; i < 2; i++) {
        const r = await fetch(`${t.base}/api/auth/login`, postJson({ email: 'x@y.z', password: 'whatever1' }));
        assert.equal(r.status, 401);
      }
      const res = await fetch(`${t.base}/api/auth/login`, postJson({ email: 'x@y.z', password: 'whatever1' }));
      assert.equal(res.status, 429);
      const body = (await res.json()) as any;
      assert.equal(body.error.code, 'rate_limited');
      assert.equal(typeof body.error.message, 'string');
    } finally {
      await t.close();
    }
  });
});
