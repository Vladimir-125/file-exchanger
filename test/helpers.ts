import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp, type Deps } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db/client.ts';
import { createRateLimits, type LimitName } from '../src/middleware/rateLimits.ts';
import { createSignaling, type SignalingHub } from '../src/realtime/signaling.ts';
import type { Mail } from '../src/services/mailer.ts';
import { createTransferService, type TransferService } from '../src/services/transfers.ts';

export type TestApp = {
  base: string;
  mail: Mail[];
  deps: Deps;
  signaling: SignalingHub;
  server: http.Server;
  close(): Promise<void>;
};

export async function makeTestApp(
  opts: {
    now?: () => number;
    configEnv?: Record<string, string>;
    rateLimits?: Partial<Record<LimitName, number>>;
    heartbeatMs?: number;
  } = {},
): Promise<TestApp> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-test-'));
  const config = loadConfig({
    APP_SECRET: 'ab'.repeat(32),
    DATA_DIR: dataDir,
    BASE_URL: '',
    ...opts.configEnv,
  });
  const { db, close: closeDb } = openDb(config.dataDir);
  const mail: Mail[] = [];
  const now = opts.now ?? Date.now;
  const big = { auth: 1e6, lookup: 1e6, miss: 1e6, upload: 1e6, ws: 1e6 };
  const limits = { ...big, ...opts.rateLimits };
  // signaling and transfers need each other: the closure reads `transfers` only once both exist
  let transfers: TransferService;
  const signaling = createSignaling({
    config,
    now,
    isStoredKey: (k) => transfers.hasReadyKey(k),
    keyInUse: (k) => transfers.keyInUse(k),
    rateLimitPerHour: limits.ws,
    joinMissPerWindow: limits.miss,
    heartbeatMs: opts.heartbeatMs,
  });
  transfers = createTransferService({ db, config, now, signaling });
  const deps: Deps = {
    config,
    db,
    mailer: { send: async (msg) => void mail.push(msg) },
    now,
    transfers,
  };
  const app = createApp(deps, createRateLimits(limits));
  const server = http.createServer(app);
  server.requestTimeout = 0; // as in src/server.ts: slow chunk bodies must not hit the default 300 s limit
  signaling.attach(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    base: `http://127.0.0.1:${port}`,
    mail,
    deps,
    signaling,
    server,
    async close() {
      signaling.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      closeDb();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** fetch wrapper that stores set-cookie and replays it; redirects are not followed. */
export function cookieJar() {
  const cookies = new Map<string, string>();
  return {
    cookie: (name: string) => cookies.get(name),
    async fetch(url: string, init: RequestInit = {}): Promise<Response> {
      const headers = new Headers(init.headers);
      if (cookies.size) headers.set('cookie', [...cookies].map(([k, v]) => `${k}=${v}`).join('; '));
      const res = await fetch(url, { redirect: 'manual', ...init, headers });
      for (const line of res.headers.getSetCookie()) {
        const [pair, ...attrs] = line.split(';').map((s) => s.trim());
        const eq = pair.indexOf('=');
        const name = pair.slice(0, eq);
        const expired = attrs.some((a) => {
          const [k, v] = a.split('=');
          const key = k.toLowerCase();
          return (key === 'max-age' && Number(v) <= 0) || (key === 'expires' && Date.parse(v) <= Date.now());
        });
        if (expired) cookies.delete(name);
        else cookies.set(name, pair.slice(eq + 1));
      }
      return res;
    },
  };
}

export const postJson = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export type CookieJar = ReturnType<typeof cookieJar>;

/** Signs up (password `password1`), confirms with the mailed link and returns the signed-in jar. */
export async function signIn(t: TestApp, email = `u${t.mail.length}@example.com`): Promise<CookieJar> {
  const jar = cookieJar();
  await fetch(`${t.base}/api/auth/signup`, postJson({ name: 'U', email, password: 'password1' }));
  const token = t.mail.at(-1)!.text.match(/\/confirm\/([A-Za-z0-9_-]{43})/)![1];
  const res = await jar.fetch(`${t.base}/api/auth/confirm`, postJson({ token, password: 'password1' }));
  if (res.status !== 200) throw new Error(`signIn failed: ${res.status} ${await res.text()}`);
  return jar;
}

export type Ready = {
  key: string;
  url: string;
  expiresAt: number;
  protected: boolean;
  files: { fileId: string; name: string; size: number }[];
};

/**
 * Completes an upload, then (protected uploads answer 202) polls its status every 20 ms until it is
 * no longer processing; expects ready. Gives up after `timeoutMs` (default 10 s) instead of looping.
 */
export async function completeReady(
  t: Pick<TestApp, 'base'>,
  c: { transferId: string; uploadToken: string },
  { timeoutMs = 10_000 } = {},
): Promise<Ready> {
  const headers = { 'x-upload-token': c.uploadToken };
  const done = await fetch(`${t.base}/api/transfers/${c.transferId}/complete`, { method: 'POST', headers });
  assert.ok(done.status === 200 || done.status === 202, `complete: ${done.status} ${await done.clone().text()}`);
  let s = (await done.json()) as any;
  if (done.status === 200) return s as Ready;
  const deadline = Date.now() + timeoutMs;
  while (s.status === 'processing') {
    if (Date.now() > deadline) throw new Error(`still processing after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 20));
    const res = await fetch(`${t.base}/api/transfers/${c.transferId}/status`, { headers });
    assert.equal(res.status, 200, await res.clone().text());
    s = await res.json();
  }
  assert.equal(s.status, 'ready', JSON.stringify(s));
  const { status: _status, ...ready } = s;
  return ready as Ready;
}

/** Runs `fn` with console.error captured (so expected failures print nothing); returns what was logged. */
export async function quietly(fn: () => Promise<void>): Promise<unknown[][]> {
  const logged: unknown[][] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    await fn();
  } finally {
    console.error = orig;
  }
  return logged;
}
