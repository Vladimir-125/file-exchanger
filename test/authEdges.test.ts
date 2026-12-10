import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeTestApp, postJson, signIn, type TestApp } from './helpers.ts';

const DAY = 24 * 3600_000;
const tokenOf = (t: TestApp) => t.mail.at(-1)!.text.match(/\/confirm\/([A-Za-z0-9_-]{43})/)![1]!;
const errCode = async (res: Response) => ((await res.json()) as any).error.code as string;

async function withApp(opts: Parameters<typeof makeTestApp>[0], fn: (t: TestApp) => Promise<void>) {
  const t = await makeTestApp(opts);
  try {
    await fn(t);
  } finally {
    await t.close();
  }
}

describe('sessions', () => {
  it('the session cookie is HttpOnly and SameSite=Lax, and Secure with COOKIE_SECURE behind a TLS proxy', async () => {
    const proxied = { COOKIE_SECURE: 'true', TRUST_PROXY: '1', BASE_URL: 'https://files.test' };
    for (const env of [{}, proxied]) {
      await withApp({ configEnv: env }, async (t) => {
        const headers: Record<string, string> = env === proxied ? { 'x-forwarded-proto': 'https' } : {};
        const post = (url: string, body: unknown) => {
          const init = postJson(body);
          return fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), ...headers } });
        };
        await post(`${t.base}/api/auth/signup`, { name: 'A', email: 'a@example.com', password: 'password1' });
        const res = await post(`${t.base}/api/auth/confirm`, { token: tokenOf(t), password: 'password1' });
        assert.equal(res.status, 200);
        const cookie = res.headers.getSetCookie().find((c) => c.startsWith('fx_sid='));
        assert.ok(cookie, 'a session cookie is set');
        assert.match(cookie, /; HttpOnly/i);
        assert.match(cookie, /; SameSite=Lax/i);
        assert.equal(/; Secure/i.test(cookie), env === proxied);
      });
    }
  });

  it('with COOKIE_SECURE, no session cookie is sent over plain HTTP', async () => {
    await withApp({ configEnv: { COOKIE_SECURE: 'true' } }, async (t) => {
      await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'A', email: 'a@example.com', password: 'password1' }));
      const res = await fetch(`${t.base}/api/auth/confirm`, postJson({ token: tokenOf(t), password: 'password1' }));
      assert.equal(res.status, 200);
      assert.equal(res.headers.getSetCookie().length, 0);
    });
  });

  it('a session ends after 7 days', async () => {
    let skew = 0;
    await withApp({ now: () => Date.now() + skew }, async (t) => {
      const jar = await signIn(t);
      const me = async () => ((await (await jar.fetch(`${t.base}/api/me`)).json()) as any).user;
      assert.ok(await me());
      skew = 7 * DAY - 60_000;
      assert.ok(await me(), 'still signed in just before the end');
      skew = 7 * DAY + 60_000;
      assert.equal(await me(), null);
      const list = await jar.fetch(`${t.base}/api/me/transfers`);
      assert.equal(list.status, 401);
      // and it cannot protect a transfer any more
      const create = await jar.fetch(`${t.base}/api/transfers`, postJson({ files: [{ name: 'a', size: 1 }], password: 'pw123456' }));
      assert.equal(create.status, 401);
      assert.equal(await errCode(create), 'auth_required');
    });
  });

  it('a cookie kept from before logout no longer signs in', async () => {
    await withApp({}, async (t) => {
      const jar = await signIn(t);
      const stolen = `fx_sid=${jar.cookie('fx_sid')}`;
      const asStolen = (url: string) => fetch(url, { headers: { cookie: stolen } });
      assert.ok(((await (await asStolen(`${t.base}/api/me`)).json()) as any).user);
      assert.equal((await jar.fetch(`${t.base}/api/auth/logout`, { method: 'POST' })).status, 204);
      assert.deepEqual(await (await asStolen(`${t.base}/api/me`)).json(), { user: null });
      assert.equal((await asStolen(`${t.base}/api/me/transfers`)).status, 401);
    });
  });

  it('logout without a session is a harmless 204', async () => {
    await withApp({}, async (t) => {
      const res = await fetch(`${t.base}/api/auth/logout`, { method: 'POST' });
      assert.equal(res.status, 204);
    });
  });

  it('a forged session cookie is ignored', async () => {
    await withApp({}, async (t) => {
      await signIn(t);
      const res = await fetch(`${t.base}/api/me`, { headers: { cookie: 'fx_sid=s%3Aforged.signature' } });
      assert.deepEqual(await res.json(), { user: null });
    });
  });
});

describe('accounts', () => {
  it('emails are matched without regard to case or surrounding spaces', async () => {
    await withApp({}, async (t) => {
      await fetch(`${t.base}/api/auth/signup`, postJson({ name: ' Ann ', email: 'Ann@Example.COM', password: 'password1' }));
      assert.equal(t.mail[0]!.to, 'ann@example.com');
      const confirmed = await fetch(`${t.base}/api/auth/confirm`, postJson({ token: tokenOf(t), password: 'password1' }));
      assert.deepEqual(((await confirmed.json()) as any).user.name, 'Ann');
      const login = await fetch(`${t.base}/api/auth/login`, postJson({ email: '  ANN@example.com ', password: 'password1' }));
      assert.equal(login.status, 200);
      // a second signup with another spelling of the same address sends nothing
      const again = await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'X', email: 'ANN@EXAMPLE.COM', password: 'password2' }));
      assert.equal(again.status, 202);
      assert.equal(t.mail.length, 1);
    });
  });

  it('a link used twice at once signs in only once', async () => {
    await withApp({}, async (t) => {
      await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'R', email: 'r@example.com', password: 'password1' }));
      const token = tokenOf(t);
      const results = await Promise.all(
        Array.from({ length: 4 }, () => fetch(`${t.base}/api/auth/confirm`, postJson({ token, password: 'password1' }))),
      );
      const statuses = results.map((r) => r.status).sort();
      assert.deepEqual(statuses, [200, 404, 404, 404]);
      for (const r of results) if (r.status === 404) assert.equal(await errCode(r), 'invalid_token');
    });
  });

  it('confirming one link revokes every other link of that account', async () => {
    await withApp({}, async (t) => {
      const email = 'k@example.com';
      await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'K', email, password: 'password1' }));
      const first = tokenOf(t);
      await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'K', email, password: 'password2' }));
      const second = tokenOf(t);
      assert.equal((await fetch(`${t.base}/api/auth/confirm`, postJson({ token: second, password: 'password2' }))).status, 200);
      const old = await fetch(`${t.base}/api/auth/confirm`, postJson({ token: first, password: 'password1' }));
      assert.equal(old.status, 404); // an old link cannot reset the password afterwards
      assert.equal((await fetch(`${t.base}/api/auth/login`, postJson({ email, password: 'password1' }))).status, 401);
    });
  });

  it('signup validates name, email and password bounds', async () => {
    await withApp({}, async (t) => {
      const ok = { name: 'A', email: 'a@example.com', password: 'password1' };
      for (const bad of [
        { ...ok, name: '   ' },
        { ...ok, name: 'n'.repeat(101) },
        { ...ok, email: 'not-an-email' },
        { ...ok, password: 'p'.repeat(201) },
        { ...ok, password: 1234567890 },
      ]) {
        const res = await fetch(`${t.base}/api/auth/signup`, postJson(bad));
        assert.equal(res.status, 400, JSON.stringify(bad).slice(0, 80));
        assert.equal(await errCode(res), 'invalid_request');
      }
      assert.equal(t.mail.length, 0);
    });
  });

  it('signup, login and confirm share the auth limiter', async () => {
    await withApp({ rateLimits: { auth: 2 } }, async (t) => {
      await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'A', email: 'a@example.com', password: 'password1' }));
      await fetch(`${t.base}/api/auth/login`, postJson({ email: 'a@example.com', password: 'password1' }));
      const res = await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'B', email: 'b@example.com', password: 'password1' }));
      assert.equal(res.status, 429);
      assert.equal(t.mail.length, 1); // the limited signup sent nothing
      // logout and /me are not limited
      assert.equal((await fetch(`${t.base}/api/auth/logout`, { method: 'POST' })).status, 204);
      assert.equal((await fetch(`${t.base}/api/me`)).status, 200);
    });
  });
});
