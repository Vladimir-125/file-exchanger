import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { completeReady } from './helpers.ts';

describe('test helpers', () => {
  it('completeReady gives up when a transfer stays processing', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(req.url?.endsWith('/complete') ? 202 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'processing' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const started = Date.now();
      await assert.rejects(completeReady({ base }, { transferId: 'x', uploadToken: 'y' }, { timeoutMs: 200 }), /still processing/);
      assert.ok(Date.now() - started < 2000);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
