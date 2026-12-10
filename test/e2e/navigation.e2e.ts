import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { e2eSuite, file, open, overflowX, signInApi, uploadFiles, visibleView, waitText, waitView } from './harness.ts';

const current = (page: Page) =>
  page.evaluate(() => [...document.querySelectorAll('.nav a[aria-current="page"]')].map((a) => (a as HTMLElement).dataset.tab));

e2eSuite('navigation', (h) => {
  test('nav tabs switch views and mark the current one', async () => {
    const page = await h.newPage();
    await open(page, h, '/');
    assert.deepEqual(await current(page), ['send']);

    await page.click('.nav a[data-tab="receive"]');
    await waitView(page, 'receive');
    assert.equal(new URL(page.url()).pathname, '/receive');
    assert.deepEqual(await current(page), ['receive']);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'key-input');

    await page.click('.nav a[data-tab="account"]');
    await waitView(page, 'account');
    assert.equal(new URL(page.url()).pathname, '/account');
    assert.deepEqual(await current(page), ['account']);

    await page.click('.brand');
    await waitView(page, 'send');
    assert.equal(new URL(page.url()).pathname, '/');
    assert.deepEqual(await current(page), ['send']);
  });

  test('the result view keeps Send current; a key page keeps Receive current', async () => {
    const page = await h.newPage();
    await open(page, h, '/');
    const key = await uploadFiles(page, [file('n.txt', 3)]);
    assert.deepEqual(await current(page), ['send']);
    await open(page, h, `/${key}`);
    await page.locator('#receive-box').waitFor();
    assert.deepEqual(await current(page), ['receive']);
    await open(page, h, '/confirm/abc');
    assert.equal(await visibleView(page), 'confirm');
    assert.deepEqual(await current(page), ['account']);
  });

  test('back and forward follow the history', async () => {
    const page = await h.newPage();
    await open(page, h, '/');
    await page.click('.nav a[data-tab="receive"]');
    await waitView(page, 'receive');
    await page.click('.nav a[data-tab="account"]');
    await waitView(page, 'account');

    await page.goBack();
    await waitView(page, 'receive');
    assert.equal(new URL(page.url()).pathname, '/receive');
    assert.deepEqual(await current(page), ['receive']);
    await page.goBack();
    await waitView(page, 'send');
    assert.deepEqual(await current(page), ['send']);
    await page.goForward();
    await waitView(page, 'receive');
    await page.goForward();
    await waitView(page, 'account');
    assert.equal(await visibleView(page), 'account');
  });

  test('an unknown nested path goes to Send', async () => {
    const page = await h.newPage();
    await open(page, h, '/receive');
    await page.evaluate(() => {
      history.pushState(null, '', '/some/nested/path');
      dispatchEvent(new PopStateEvent('popstate'));
    });
    await page.waitForURL(h.url('/'));
    await waitView(page, 'send');
    assert.deepEqual(await current(page), ['send']);
  });

  test('a trailing slash is ignored', async () => {
    const page = await h.newPage();
    await open(page, h, '/');
    await page.evaluate(() => {
      history.pushState(null, '', '/account/');
      dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitView(page, 'account');
  });
});

e2eSuite('mobile layout (390x844)', (h) => {
  const viewport = { width: 390, height: 844 };
  const noOverflow = async (page: Page, what: string) => assert.equal(await overflowX(page), 0, `${what} scrolls sideways`);

  test('send, result, receive and direct screens fit the width', async () => {
    const page = await h.newPage({ viewport });
    await open(page, h, '/');
    await noOverflow(page, 'send (empty)');
    const long = `${'a-very-long-file-name-without-any-breaks'.repeat(3)}.txt`;
    await page.setInputFiles('#file-input', [file(long, 2000), file('b.txt', 10, 2)]);
    await waitText(page, '#send-total', '2 files');
    await noOverflow(page, 'send (files picked)');
    await page.click('#btn-upload');
    await waitView(page, 'result');
    await noOverflow(page, 'result');
    const key = (await page.locator('#result-key').textContent())!;

    await open(page, h, '/receive');
    await noOverflow(page, 'receive form');
    await open(page, h, `/${key}`);
    await page.locator('#receive-box').waitFor();
    await noOverflow(page, 'receive files');
    await open(page, h, '/ZZZZZZ');
    await waitText(page, '#receive-error', 'Nothing found');
    await noOverflow(page, 'receive error');

    await open(page, h, '/');
    await page.setInputFiles('#file-input', [file('c.txt', 10, 3)]);
    await page.click('#btn-direct');
    await waitText(page, '#direct-status', 'Waiting for the receiver...');
    await noOverflow(page, 'direct sender');
  });

  test('account screens fit the width', async () => {
    const page = await h.newPage({ viewport });
    await open(page, h, '/account');
    await noOverflow(page, 'sign in');
    await page.click('#show-signup');
    await page.locator('#signup-form').waitFor();
    await noOverflow(page, 'sign up');
    await open(page, h, '/confirm/abc');
    await noOverflow(page, 'confirm');

    await signInApi(page, h, 'mobile@example.com');
    await open(page, h, '/');
    await uploadFiles(page, [file('m.txt', 10)], 'pw');
    await open(page, h, '/account');
    await page.locator('#my-transfers li').waitFor();
    await noOverflow(page, 'my transfers');
  });
});
