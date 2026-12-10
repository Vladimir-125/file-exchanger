import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  download,
  e2eSuite,
  file,
  open,
  signInApi,
  text,
  unzipStored,
  uploadFiles,
  visibleView,
  waitText,
  waitView,
  type Harness,
} from './harness.ts';

/** Uploads through the UI in its own context; returns the key and the files. */
async function stored(h: Harness, password?: string) {
  const page = await h.newPage();
  if (password !== undefined) await signInApi(page, h, `owner${Date.now()}${Math.random()}@example.com`);
  await open(page, h, '/');
  const files = [file('photo.jpg', 300 * 1024, 7), file('readme.txt', 123, 8)];
  const key = await uploadFiles(page, files, password);
  return { page, key, files };
}

e2eSuite('receive', (h) => {
  test('opens a key typed in lowercase and downloads each file and the zip', async () => {
    const { key, files } = await stored(h);
    const page = await h.newPage();
    await open(page, h, '/receive');
    assert.equal(await visibleView(page), 'receive');
    await page.fill('#key-input', key.toLowerCase());
    await page.press('#key-input', 'Enter');
    await page.waitForURL(h.url(`/${key}`));
    await page.locator('#receive-box').waitFor();
    assert.equal(await text(page, '#receive-key'), `Key ${key}`);
    assert.match(await text(page, '#receive-expiry'), /^Expires in /);
    assert.deepEqual(await page.locator('#receive-files .name').allTextContents(), ['photo.jpg', 'readme.txt']);

    for (const f of files) {
      const got = await download(page, `a[aria-label="Download ${f.name}"]`);
      assert.equal(got.name, f.name);
      assert.ok(got.data.equals(f.buffer), `${f.name} bytes match`);
    }

    assert.equal(await page.isVisible('#receive-zip'), true);
    const zip = await download(page, '#receive-zip');
    assert.equal(zip.name, `${key}.zip`);
    const entries = unzipStored(zip.data);
    assert.deepEqual([...entries.keys()].sort(), ['photo.jpg', 'readme.txt']);
    for (const f of files) assert.ok(entries.get(f.name)!.equals(f.buffer), `${f.name} in the zip matches`);
  });

  test('opens a key from its link; a single file has no zip button', async () => {
    const page0 = await h.newPage();
    await open(page0, h, '/');
    const one = file('only.bin', 5000, 9);
    const key = await uploadFiles(page0, [one]);

    const page = await h.newPage();
    await open(page, h, `/${key}`);
    await page.locator('#receive-box').waitFor();
    assert.equal(await page.inputValue('#key-input'), key);
    assert.equal(await page.isHidden('#receive-zip'), true);
    const got = await download(page, 'a[aria-label="Download only.bin"]');
    assert.ok(got.data.equals(one.buffer));
  });

  test('reports an unknown key and a malformed key', async () => {
    const page = await h.newPage();
    await open(page, h, '/receive');
    await page.fill('#key-input', 'zzzzzz');
    await page.click('#key-form button[type="submit"]');
    await page.waitForURL(h.url('/ZZZZZZ'));
    await waitText(page, '#receive-error', 'Nothing found for this key. It may have expired.');
    assert.equal(await page.isHidden('#receive-box'), true);

    await open(page, h, '/receive');
    await page.fill('#key-input', 'abc');
    await page.click('#key-form button[type="submit"]');
    await waitText(page, '#receive-error', 'A key has 6 letters and digits, for example K7PX3M.');
    assert.equal(new URL(page.url()).pathname, '/receive');

    // a link with characters outside the key alphabet
    await open(page, h, '/ABCDE1');
    await waitText(page, '#receive-error', 'This is not a valid key. Check it and try again.');
  });
});

e2eSuite('password-protected transfers', (h) => {
  test('the password field needs a signed-in user', async () => {
    const page = await h.newPage();
    await open(page, h, '/');
    assert.equal(await page.isHidden('#password-row'), true);
    await page.click('#password-note a');
    await waitView(page, 'account');

    await signInApi(page, h, 'pw-field@example.com');
    await open(page, h, '/');
    assert.equal(await page.isVisible('#password-row'), true);
    assert.equal(await page.isHidden('#password-note'), true);
    // a password turns direct sending off
    await page.setInputFiles('#file-input', [file('a', 10)]);
    await page.fill('#send-password', 'secret');
    assert.equal(await page.isDisabled('#btn-direct'), true);
    assert.equal(await page.isVisible('#direct-password-note'), true);
    await page.fill('#send-password', '');
    assert.equal(await page.isEnabled('#btn-direct'), true);
    assert.equal(await page.isHidden('#direct-password-note'), true);
  });

  test('uploads protected; the receiver unlocks with the right password and downloads', async () => {
    const { page: sender, key, files } = await stored(h, 'open sesame');
    assert.equal(await sender.isVisible('#result-protected'), true);
    assert.equal(await text(sender, '#result-protected'), 'Protected with a password. Share the password separately.');

    const page = await h.newPage();
    await open(page, h, `/${key}`);
    await page.locator('#unlock-form').waitFor();
    assert.equal(await page.locator('#receive-files li').count(), 0);
    assert.equal(await page.isHidden('#receive-zip'), true);
    // nothing downloads without the password
    assert.equal((await fetch(h.url(`/api/transfers/${key}/zip`))).status, 401);

    await page.fill('#unlock-password', 'wrong one');
    await page.click('#unlock-form button[type="submit"]');
    await waitText(page, '#receive-error', 'Wrong password.');
    assert.equal(await page.isVisible('#unlock-form'), true);

    await page.fill('#unlock-password', 'open sesame');
    await page.click('#unlock-form button[type="submit"]');
    await page.locator('#unlock-form').waitFor({ state: 'hidden' });
    assert.equal(await text(page, '#receive-error'), '');
    assert.deepEqual(await page.locator('#receive-files .name').allTextContents(), ['photo.jpg', 'readme.txt']);
    for (const f of files) {
      const got = await download(page, `a[aria-label="Download ${f.name}"]`);
      assert.ok(got.data.equals(f.buffer), `${f.name} decrypts to the uploaded bytes`);
    }
    const entries = unzipStored((await download(page, '#receive-zip')).data);
    for (const f of files) assert.ok(entries.get(f.name)!.equals(f.buffer), `${f.name} in the zip matches`);
  });
});
