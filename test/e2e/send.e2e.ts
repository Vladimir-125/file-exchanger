import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { bytes, e2eSuite, file, open, text, uploadFiles, visibleView, waitText, waitView } from './harness.ts';

e2eSuite('send page', (h) => {
  test('shows the limits and an empty, disabled form', async () => {
    const page = await h.newPage();
    await open(page, h, '/');
    assert.equal(await visibleView(page), 'send');
    assert.equal(await text(page, '#limits'), 'Up to 3 files, 1.0 MB each, 2.0 MB in total. Uploads are kept for 24 hours.');
    assert.equal(await page.locator('#send-files li').count(), 0);
    assert.equal(await page.isHidden('#send-total'), true);
    assert.equal(await page.isDisabled('#btn-upload'), true);
    assert.equal(await page.isDisabled('#btn-direct'), true);
    // signed out: no password field, a hint to sign in instead
    assert.equal(await page.isHidden('#password-row'), true);
    assert.equal(await page.isVisible('#password-note'), true);
  });

  test('lists picked files with totals, skips duplicates and removes files', async (t) => {
    const page = await h.newPage();
    await open(page, h, '/');
    // files on disk, so picking one again gives the same name, size and modification time
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-e2e-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const onDisk = (name: string, size: number, seed: number) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, bytes(size, seed));
      return p;
    };
    const a = onDisk('a.txt', 1000, 1);
    await page.setInputFiles('#file-input', [a, onDisk('b.bin', 2048, 2)]);
    await waitText(page, '#send-total', '2 files, 3.0 KB');
    assert.deepEqual(await page.locator('#send-files .name').allTextContents(), ['a.txt', 'b.bin']);
    assert.deepEqual(await page.locator('#send-files .size').allTextContents(), ['1000 B', '2.0 KB']);
    assert.equal(await page.isEnabled('#btn-upload'), true);
    assert.equal(await page.isEnabled('#btn-direct'), true);

    // picking the same file again does not add it twice; a new one is appended
    await page.setInputFiles('#file-input', [a, onDisk('c.txt', 10, 3)]);
    await waitText(page, '#send-total', '3 files');
    assert.deepEqual(await page.locator('#send-files .name').allTextContents(), ['a.txt', 'b.bin', 'c.txt']);

    await page.click('button[aria-label="Remove b.bin"]');
    await waitText(page, '#send-total', '2 files, 1010 B');
    assert.deepEqual(await page.locator('#send-files .name').allTextContents(), ['a.txt', 'c.txt']);

    await page.click('button[aria-label="Remove a.txt"]');
    await page.click('button[aria-label="Remove c.txt"]');
    await page.locator('#send-total').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#send-files li').count(), 0);
    assert.equal(await page.isDisabled('#btn-upload'), true);
  });

  test('refuses too many files', async () => {
    const page = await h.newPage();
    await open(page, h, '/');
    await page.setInputFiles('#file-input', [1, 2, 3, 4].map((i) => file(`f${i}.txt`, 10, i)));
    await page.click('#btn-upload');
    await waitText(page, '#send-error', 'You can send up to 3 files at once.');
    assert.equal(await visibleView(page), 'send');
  });

  test('refuses a file over the per-file limit', async () => {
    const page = await h.newPage();
    await open(page, h, '/');
    await page.setInputFiles('#file-input', [file('small.txt', 10), file('big.bin', 1.5 * 2 ** 20)]);
    await page.click('#btn-upload');
    await waitText(page, '#send-error', '"big.bin" is larger than the 1.0 MB limit per file.');
    assert.equal(await visibleView(page), 'send');
  });

  test('refuses files over the total limit', async () => {
    const page = await h.newPage();
    await open(page, h, '/');
    const size = 0.9 * 2 ** 20;
    await page.setInputFiles('#file-input', [file('x1', size, 1), file('x2', size, 2), file('x3', size, 3)]);
    await page.click('#btn-upload');
    await waitText(page, '#send-error', 'The files together are larger than the 2.0 MB limit.');
    // picking files again clears the error
    await page.click('button[aria-label="Remove x3"]');
    await page.setInputFiles('#file-input', [file('tiny', 1)]);
    assert.equal(await text(page, '#send-error'), '');
  });

  test('uploads and shows key, link, QR, expiry and files; send more starts over', async () => {
    const page = await h.newPage();
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: h.app.base });
    await open(page, h, '/');
    // 600 KB: three chunks of 256 KB
    const key = await uploadFiles(page, [file('report.pdf', 600 * 1024), file('notes.txt', 42, 2)]);
    assert.match(key, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
    assert.equal(new URL(page.url()).pathname, '/', 'the result view keeps the address');
    const url = await page.inputValue('#result-url');
    assert.equal(url, h.url(`/${key}`));
    assert.equal(await page.locator('#result-qr canvas, #result-qr img').count() > 0, true, 'QR code rendered');
    assert.match(await text(page, '#result-expiry'), /^Expires in 23 h 59 min$|^Expires in 1 d 0 h$/);
    assert.equal(await page.isHidden('#result-protected'), true);
    assert.deepEqual(await page.locator('#result-files .name').allTextContents(), ['report.pdf', 'notes.txt']);
    assert.deepEqual(await page.locator('#result-files .size').allTextContents(), ['600 KB', '42 B']);

    await page.click('#btn-copy');
    await waitText(page, '#copy-status', 'Link copied.');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), url);

    // the stored transfer is really there
    const res = await fetch(h.url(`/api/transfers/${key}`));
    assert.equal(res.status, 200);

    await page.click('#btn-send-more');
    await waitView(page, 'send');
    assert.equal(await page.locator('#send-files li').count(), 0);
    assert.equal(await page.isDisabled('#btn-upload'), true);
    assert.equal(await page.isHidden('#send-progress'), true);
  });
});
