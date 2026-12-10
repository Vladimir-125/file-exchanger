import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';

const SECRET = 'a'.repeat(64);
const cfg = (env: Record<string, string | undefined> = {}) =>
  loadConfig({ APP_SECRET: SECRET, ...env });

test('defaults', () => {
  const c = cfg();
  assert.equal(c.port, 3000);
  assert.equal(c.keyLength, 6);
  assert.equal(c.transferTtlMs, 24 * 3600e3);
  assert.equal(c.chunkBytes, 50 * 2 ** 20);
  assert.equal(c.maxFileBytes, 2000 * 2 ** 20);
  assert.equal(c.maxTransferBytes, 4000 * 2 ** 20);
  assert.equal(c.maxFilesPerTransfer, 20);
  assert.equal(c.liveKeyTtlMs, 600e3);
  assert.equal(c.uploadAbandonMs, 3600e3);
  assert.equal(c.smtpUrl, null);
  assert.equal(c.baseUrl, '');
  assert.equal(c.cookieSecure, false);
  assert.equal(c.storageCapBytes, 50 * 2 ** 30);
  assert.deepEqual(c.iceServers, [{ urls: 'stun:stun.l.google.com:19302' }]);
  assert.equal(c.appSecret.length, 32);
  assert.ok(c.dataDir.startsWith('/'));
});

test('missing APP_SECRET generates a random 32-byte secret and warns', () => {
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (m: string) => void warnings.push(m);
  try {
    const a = loadConfig({});
    const b = loadConfig({});
    assert.equal(a.appSecret.length, 32);
    assert.notDeepEqual(a.appSecret, b.appSecret);
  } finally {
    console.warn = orig;
  }
  assert.equal(warnings.length, 2);
});

test('STORAGE_CAP_GB accepts decimals', () => {
  assert.equal(cfg({ STORAGE_CAP_GB: '0.003' }).storageCapBytes, Math.floor(0.003 * 2 ** 30));
});

test('COOKIE_SECURE', () => {
  assert.equal(cfg({ COOKIE_SECURE: 'true' }).cookieSecure, true);
  assert.equal(cfg({ COOKIE_SECURE: '1' }).cookieSecure, true);
  assert.equal(cfg({ COOKIE_SECURE: 'no' }).cookieSecure, false);
});

test('TRUST_PROXY parsing', () => {
  for (const v of ['', 'false', '0']) assert.equal(cfg({ TRUST_PROXY: v }).trustProxy, false);
  const proxied = (v: string) => cfg({ TRUST_PROXY: v, BASE_URL: 'https://files.example.com' }).trustProxy;
  assert.equal(proxied('true'), 1);
  assert.equal(proxied('2'), 2);
  assert.equal(proxied('loopback'), 'loopback');
});

test('TRUST_PROXY without BASE_URL is refused: links must not come from forwarded headers', () => {
  for (const env of [{ TRUST_PROXY: '1' }, { TRUST_PROXY: 'loopback', BASE_URL: '' }]) {
    assert.throws(() => cfg(env), /BASE_URL must be set when TRUST_PROXY is/);
  }
  assert.equal(cfg({ TRUST_PROXY: 'false' }).baseUrl, '');
});

test('TURN server is appended to iceServers', () => {
  const c = cfg({ TURN_URL: 'turn:x:3478', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'p' });
  assert.deepEqual(c.iceServers[1], { urls: 'turn:x:3478', username: 'u', credential: 'p' });
  assert.equal(c.iceServers.length, 2);
});

test('STUN_URLS: unset is the default, empty means none, a list replaces it', () => {
  const stun = (v?: string) => cfg({ STUN_URLS: v }).iceServers;
  assert.deepEqual(stun(undefined), [{ urls: 'stun:stun.l.google.com:19302' }]);
  assert.deepEqual(stun(''), []);
  assert.deepEqual(stun('  '), []);
  assert.deepEqual(stun('stun:a.example:3478'), [{ urls: 'stun:a.example:3478' }]);
  assert.deepEqual(stun(' stun:a.example:3478 , stun:b.example ,'), [{ urls: ['stun:a.example:3478', 'stun:b.example'] }]);
  const withTurn = cfg({ STUN_URLS: '', TURN_URL: 'turn:x:3478' }).iceServers;
  assert.deepEqual(withTurn, [{ urls: 'turn:x:3478' }]);
});

test('APP_SECRET validation', () => {
  assert.deepEqual(cfg().appSecret, Buffer.from(SECRET, 'hex'));
  assert.throws(() => loadConfig({ APP_SECRET: 'short' }));
});

test('an empty APP_SECRET (copied .env.example) counts as unset', () => {
  const orig = console.warn;
  console.warn = () => {};
  try {
    assert.equal(loadConfig({ APP_SECRET: '' }).appSecret.length, 32);
  } finally {
    console.warn = orig;
  }
});

test('limits are validated', () => {
  assert.throws(() => cfg({ KEY_LENGTH: '3' }));
  assert.throws(() => cfg({ KEY_LENGTH: '13' }));
  assert.equal(cfg({ KEY_LENGTH: '8' }).keyLength, 8);
  assert.throws(() => cfg({ CHUNK_MB: '200' }));
});

test('BASE_URL is trimmed and loses trailing slashes', () => {
  assert.equal(cfg({ BASE_URL: ' https://files.example.com/ ' }).baseUrl, 'https://files.example.com');
  assert.equal(cfg({ BASE_URL: 'https://files.example.com//' }).baseUrl, 'https://files.example.com');
  assert.equal(cfg({ BASE_URL: 'https://x.test/app/' }).baseUrl, 'https://x.test/app');
  assert.equal(cfg({ BASE_URL: '  ' }).baseUrl, '');
});

test('BASE_URL must be an http(s) URL', () => {
  assert.throws(() => cfg({ BASE_URL: 'files.example.com' }), /BASE_URL/);
  assert.throws(() => cfg({ BASE_URL: 'ftp://files.example.com' }), /BASE_URL/);
});

test('numeric settings refuse junk, out-of-range and fractional values', () => {
  for (const env of [
    { PORT: '70000' },
    { PORT: '-1' },
    { PORT: '80.5' },
    { PORT: 'http' },
    { MAX_FILE_MB: 'lots' },
    { MAX_FILE_MB: '0' },
    { MAX_FILES_PER_TRANSFER: '0' },
    { MAX_FILES_PER_TRANSFER: '2.5' },
    { TRANSFER_TTL_HOURS: 'Infinity' },
    { STORAGE_CAP_GB: '-1' },
    { CHUNK_MB: '95.01' },
    { UPLOAD_ABANDON_MINUTES: '0' },
  ]) {
    assert.throws(() => cfg(env), undefined, JSON.stringify(env));
  }
  // empty means the default, as in a copied .env.example
  assert.equal(cfg({ PORT: '', CHUNK_MB: '' }).port, 3000);
  assert.equal(cfg({ CHUNK_MB: '95' }).chunkBytes, 95 * 2 ** 20);
  assert.equal(cfg({ TRANSFER_TTL_HOURS: '0.5' }).transferTtlMs, 1800e3);
});

test('optional mail and TURN settings', () => {
  const c = cfg({ SMTP_URL: 'smtp://mail.test:25', MAIL_FROM: 'Files <f@x.test>', TURN_URL: 'turn:x', TURN_USERNAME: '' });
  assert.equal(c.smtpUrl, 'smtp://mail.test:25');
  assert.equal(c.mailFrom, 'Files <f@x.test>');
  assert.deepEqual(c.iceServers[1], { urls: 'turn:x' }); // empty credentials are left out
  assert.equal(cfg({ SMTP_URL: '' }).smtpUrl, null);
  assert.equal(cfg().mailFrom, 'File Exchanger <no-reply@localhost>');
});
