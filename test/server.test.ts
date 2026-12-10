import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { startServer } from '../src/server.ts';

test('startServer serves the API and close() frees the port', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-server-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logs: string[] = [];
  const srv = await startServer(
    { PORT: '0', DATA_DIR: dir, APP_SECRET: 'ab'.repeat(32) },
    { log: (m) => logs.push(m) },
  );
  try {
    const res = await fetch(`${srv.url}/api/config`);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { keyLength: number }).keyLength, 6);
    assert.deepEqual(logs, [`Listening on ${srv.url}`]);
    const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws`);
    await new Promise((resolve, reject) => (ws.once('open', resolve), ws.once('error', reject)));
    ws.send(JSON.stringify({ type: 'host' }));
    const hosted = JSON.parse(String(await new Promise((resolve) => ws.once('message', resolve)))) as { type: string };
    assert.equal(hosted.type, 'hosted');
    // the socket stays open: close() must still end it
    const closed = new Promise((resolve) => ws.once('close', resolve));
    await srv.close();
    await closed;
  } finally {
    await srv.close();
  }
  await srv.close(); // idempotent
  const port = Number(new URL(srv.url).port);
  await assert.rejects(
    new Promise<void>((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => (s.destroy(), resolve()));
      s.once('error', reject);
    }),
  );
});

test('startServer rejects when the port is taken, and a bad config fails before touching the data dir', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-server-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { DATA_DIR: dir, APP_SECRET: 'ab'.repeat(32) };
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(0, resolve));
  t.after(() => blocker.close());
  const port = String((blocker.address() as net.AddressInfo).port);
  await assert.rejects(startServer({ ...env, PORT: port }, { log: () => {} }), { code: 'EADDRINUSE' });
  // the failed start let go of everything: the same data dir starts fine on a free port
  const srv = await startServer({ ...env, PORT: '0' }, { log: () => {} });
  await srv.close();

  const fresh = path.join(dir, 'fresh');
  await assert.rejects(startServer({ PORT: '0', DATA_DIR: fresh, APP_SECRET: 'short' }, { log: () => {} }));
  await assert.rejects(startServer({ ...env, PORT: '0', DATA_DIR: fresh, TRUST_PROXY: '1' }, { log: () => {} }), /BASE_URL/);
  assert.equal(fs.existsSync(fresh), false);
});
