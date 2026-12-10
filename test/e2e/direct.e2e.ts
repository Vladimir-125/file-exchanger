import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import WebSocket from 'ws';
import { download, e2eSuite, file, open, text, visibleView, waitText, waitView, type Harness, type TestFile } from './harness.ts';

/** Starts a direct send of `files`; resolves with the sender page and its live key. */
async function host(h: Harness, files: TestFile[]): Promise<{ sender: Page; key: string }> {
  const sender = await h.newPage();
  await open(sender, h, '/');
  await sender.setInputFiles('#file-input', files);
  await sender.click('#btn-direct');
  await waitView(sender, 'direct');
  await waitText(sender, '#direct-status', 'Waiting for the receiver...');
  const key = await text(sender, '#direct-key');
  assert.match(key, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
  return { sender, key };
}

/** A bare signaling client that joins `key` and never answers; resolves once joined. */
async function joinRaw(h: Harness, key: string): Promise<WebSocket> {
  const ws = new WebSocket(h.app.base.replace(/^http/, 'ws') + '/ws');
  await new Promise<void>((resolve, reject) => {
    ws.once('error', reject);
    ws.once('open', () => ws.send(JSON.stringify({ type: 'join', key })));
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data));
      if (msg.type === 'joined') resolve();
      else if (msg.type !== 'signal') reject(new Error(`join answered ${msg.type}`));
    });
  });
  return ws;
}

e2eSuite('direct transfer', (h) => {
  test('the sender gets a key; the receiver opens the link and gets the files', async () => {
    const files = [file('clip.mov', 700 * 1024, 3), file('empty.txt', 0, 4)];
    const { sender, key } = await host(h, files);
    assert.equal(await sender.isVisible('#direct-sender'), true);
    assert.equal(await sender.inputValue('#direct-url'), h.url(`/${key}`));
    assert.equal(await sender.locator('#direct-qr canvas, #direct-qr img').count() > 0, true, 'QR code rendered');
    assert.match(await text(sender, '#direct-expiry'), /^Key expires in \d+ min/);
    assert.equal(await visibleView(sender), 'direct');
    assert.equal(await sender.locator('.nav a[aria-current]').count(), 0, 'no tab is current on the direct view');

    const receiver = await h.newPage();
    await open(receiver, h, `/${key}`);
    await waitView(receiver, 'direct');
    await waitText(receiver, '#direct-status', 'All files received. Save them before leaving this page.');
    assert.equal(await receiver.isHidden('#direct-sender'), true);
    assert.deepEqual(await receiver.locator('#direct-files .name').allTextContents(), ['clip.mov', 'empty.txt']);
    for (const f of files) {
      const got = await download(receiver, `a[aria-label="Save ${f.name}"]`);
      assert.equal(got.name, f.name);
      assert.ok(got.data.equals(f.buffer), `${f.name} bytes match`);
    }

    await waitText(sender, '#direct-status', 'All files were delivered.');
    assert.equal(await sender.isHidden('#direct-sender'), true);

    // the receiver's Cancel leaves for the Receive page
    await receiver.click('#btn-direct-cancel');
    await receiver.waitForURL(h.url('/receive'));
    await waitView(receiver, 'receive');
    // the key is gone once the transfer is done
    const third = await h.newPage();
    await open(third, h, `/${key}`);
    await waitText(third, '#receive-error', 'Nothing found for this key. It may have expired.');
  });

  test('the sender cancels: back to Send, and the key no longer opens', async () => {
    const { sender, key } = await host(h, [file('a.txt', 10)]);
    await sender.click('#btn-direct-cancel');
    await sender.waitForURL(h.url('/'));
    await waitView(sender, 'send');

    const receiver = await h.newPage();
    await open(receiver, h, `/${key}`);
    await waitText(receiver, '#receive-error', 'Nothing found for this key. It may have expired.');
    assert.equal(await visibleView(receiver), 'receive');
  });

  test('a receiver that leaves frees the key for the next one', async () => {
    const files = [file('b.bin', 64 * 1024, 5)];
    const { sender, key } = await host(h, files);
    // a receiver that joins and leaves without answering the offer
    const ghost = await joinRaw(h, key);
    await waitText(sender, '#direct-status', 'Receiver found. Connecting directly...');
    ghost.close();
    await waitText(sender, '#direct-status', 'The receiver left. Waiting for the receiver...');
    assert.match(await text(sender, '#direct-expiry'), /^Key expires in /);

    const receiver = await h.newPage();
    await open(receiver, h, `/${key}`);
    await waitText(receiver, '#direct-status', 'All files received.');
    const got = await download(receiver, 'a[aria-label="Save b.bin"]');
    assert.ok(got.data.equals(files[0]!.buffer));
    await waitText(sender, '#direct-status', 'All files were delivered.');
  });

  test('a second receiver on a busy key is told someone else is receiving', async () => {
    const { sender, key } = await host(h, [file('d.bin', 10, 7)]);
    const ghost = await joinRaw(h, key); // holds the room, so the browser receiver below is the second one
    try {
      const receiver = await h.newPage();
      await open(receiver, h, `/${key}`);
      await waitText(receiver, '#receive-error', 'Someone else is already receiving these files. Ask the sender to start again.');
      assert.equal(await visibleView(receiver), 'receive');
    } finally {
      ghost.close();
    }
    await waitText(sender, '#direct-status', 'The receiver left. Waiting for the receiver...');
  });

  test('opening an unknown key reports nothing found', async () => {
    const receiver = await h.newPage();
    await open(receiver, h, '/XXXXXX');
    await waitText(receiver, '#receive-error', 'Nothing found for this key. It may have expired.');
    assert.equal(await visibleView(receiver), 'receive');
    assert.equal(await receiver.isHidden('#receive-box'), true);
  });
});
