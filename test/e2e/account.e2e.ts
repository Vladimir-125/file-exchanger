import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quietly } from '../helpers.ts';
import { confirmLink, e2eSuite, file, open, signInApi, text, uploadFiles, visibleView, waitText, waitView } from './harness.ts';

e2eSuite('account', (h) => {
  test('shows the sign in screen by default and switches to sign up and back', async () => {
    const page = await h.newPage();
    await open(page, h, '/account');
    assert.equal(await visibleView(page), 'account');
    assert.equal(await text(page, '#account-title'), 'Sign in');
    assert.equal(await page.isVisible('#login-form'), true);
    assert.equal(await page.isHidden('#signup-form'), true);
    assert.equal(await page.isHidden('#account-in'), true);

    await page.click('#show-signup');
    await page.locator('#signup-form').waitFor();
    assert.equal(await page.isHidden('#login-form'), true);
    assert.equal(await text(page, '#account-title'), 'Create an account');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'signup-name');

    await page.click('#show-login');
    await page.locator('#login-form').waitFor();
    assert.equal(await page.isHidden('#signup-form'), true);
    assert.equal(await text(page, '#account-title'), 'Sign in');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'login-email');
  });

  test('signs up, confirms with the mailed link and password, signs out and back in', async () => {
    const email = 'new-user@example.com';
    const page = await h.newPage();
    await open(page, h, '/account');
    await page.click('#show-signup');
    await page.fill('#signup-name', 'Ada');
    await page.fill('#signup-email', email);
    await page.fill('#signup-password', 'correct horse');
    await page.click('#signup-form button[type="submit"]');
    await waitText(page, '#signup-status', 'Check your email for a confirmation link.');
    assert.equal(await page.inputValue('#signup-email'), '', 'the form is cleared');

    // not confirmed yet: signing in is refused
    await page.click('#show-login');
    await page.fill('#login-email', email);
    await page.fill('#login-password', 'correct horse');
    await page.click('#login-form button[type="submit"]');
    await waitText(page, '#login-error', 'Confirm your email first');

    const link = confirmLink(h, email);
    await open(page, h, new URL(link).pathname);
    await waitView(page, 'confirm');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'confirm-password');
    await page.fill('#confirm-password', 'not my password');
    await page.click('#confirm-form button[type="submit"]');
    await waitText(page, '#confirm-error', 'Wrong password.');

    await page.fill('#confirm-password', 'correct horse');
    await page.click('#confirm-form button[type="submit"]');
    await page.waitForURL(h.url('/account'));
    await page.locator('#account-in').waitFor();
    assert.equal(await text(page, '#account-name'), 'Ada');
    assert.equal(await text(page, '#account-email'), `(${email})`);
    assert.equal(await text(page, '#account-title'), 'Account');
    await page.locator('#my-empty').waitFor();

    // the link is used up
    await open(page, h, new URL(link).pathname);
    await page.fill('#confirm-password', 'correct horse');
    await page.click('#confirm-form button[type="submit"]');
    await waitText(page, '#confirm-error', 'This link is invalid, expired or already used.');
    assert.equal(await page.isHidden('#confirm-form'), true);

    await open(page, h, '/account');
    await page.click('#btn-logout');
    await page.locator('#login-form').waitFor();
    assert.equal(await page.isHidden('#account-in'), true);
    assert.equal(await text(page, '#account-title'), 'Sign in');
    const me = await page.context().request.get(h.url('/api/me'));
    assert.equal((await me.json()).user, null, 'the session is gone');

    await page.fill('#login-email', email);
    await page.fill('#login-password', 'wrong password');
    await page.click('#login-form button[type="submit"]');
    await waitText(page, '#login-error', 'Wrong email or password.');

    await page.fill('#login-password', 'correct horse');
    await page.click('#login-form button[type="submit"]');
    await page.locator('#account-in').waitFor();
    assert.equal(await text(page, '#account-name'), 'Ada');
    assert.equal(await page.inputValue('#login-password'), '', 'the sign in form is cleared');
  });

  test(
    'a confirmation link that cannot be decoded shows the invalid-link text',
    {
      todo:
        'BUG: GET /confirm/%E0%A4%A fails to decode the route param; errorMiddleware (src/errors.ts:26) logs the URIError ' +
        'and answers 500 instead of serving the page, so account.showConfirm(null) is unreachable',
    },
    async () => {
      const page = await h.newPage();
      let status = 0;
      // the server logs the failure: keep the output clean
      await quietly(async () => {
        status = (await page.goto(h.url('/confirm/%E0%A4%A')))?.status() ?? 0;
      });
      assert.equal(status, 200, 'the confirm page is served');
      await page.waitForFunction(() => !document.getElementById('main')!.hasAttribute('aria-busy'));
      await waitText(page, '#confirm-error', 'This link is invalid');
      assert.equal(await page.isHidden('#confirm-form'), true);
    },
  );

  test('my transfers lists an upload; delete removes it', async () => {
    const page = await h.newPage();
    await signInApi(page, h, 'lister@example.com');
    await open(page, h, '/');
    const key = await uploadFiles(page, [file('one.txt', 100), file('two.txt', 200, 2)], 'pw');

    await page.click('#nav-account');
    await waitView(page, 'account');
    const row = page.locator('#my-transfers li', { hasText: key });
    await row.waitFor();
    assert.equal(await page.isHidden('#my-empty'), true);
    const meta = (await row.locator('.meta').textContent()) ?? '';
    assert.match(meta, /^2 files, password protected\. Expires in .+\. one\.txt, two\.txt$/);
    assert.equal(await row.locator('.size').textContent(), '300 B');

    // Open goes to the receive page for that key
    await row.locator('a', { hasText: 'Open' }).click();
    await page.waitForURL(h.url(`/${key}`));
    await page.locator('#unlock-form').waitFor();
    await page.goBack();
    await waitView(page, 'account');

    // dismissing the confirmation keeps the transfer
    page.once('dialog', (d) => void d.dismiss());
    await page.click(`button[aria-label="Delete transfer ${key}"]`);
    assert.equal(await row.count(), 1);
    assert.equal((await fetch(h.url(`/api/transfers/${key}`))).status, 200);

    page.once('dialog', (d) => {
      assert.match(d.message(), new RegExp(`Delete transfer ${key}\\?`));
      void d.accept();
    });
    await page.click(`button[aria-label="Delete transfer ${key}"]`);
    await page.locator('#my-empty').waitFor();
    assert.equal(await row.count(), 0);
    assert.equal(await text(page, '#my-error'), '');
    assert.equal((await fetch(h.url(`/api/transfers/${key}`))).status, 404);
  });

  test('the send page offers a password once signed in through the UI', async () => {
    const page = await h.newPage();
    await page.context().request.post(h.url('/api/auth/signup'), {
      data: { name: 'Bo', email: 'bo@example.com', password: 'password1' },
    });
    await page.context().request.post(h.url('/api/auth/confirm'), {
      data: { token: confirmLink(h, 'bo@example.com').split('/confirm/')[1], password: 'password1' },
    });
    await page.context().clearCookies(); // signed up and confirmed, but signed out
    await open(page, h, '/account');
    await page.fill('#login-email', 'BO@example.com ');
    await page.fill('#login-password', 'password1');
    await page.click('#login-form button[type="submit"]');
    await page.locator('#account-in').waitFor();
    await page.click('.nav a[data-tab="send"]');
    await waitView(page, 'send');
    assert.equal(await page.isVisible('#password-row'), true);
  });
});
