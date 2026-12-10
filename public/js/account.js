// Account view: sign in, sign up, sign out, and the signed-in user's transfers.

import { api, ApiError, friendlyError } from './api.js';
import { $, fileRow, formatDuration, h, setText, showView } from './ui.js';

let app;
let loadId = 0;
let confirmToken = '';

export function init(ctx) {
  app = ctx;

  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setText('login-error', '');
    try {
      const { user } = await api.login($('login-email').value.trim(), $('login-password').value);
      $('login-form').reset();
      app.setUser(user);
      show();
    } catch (err) {
      setText('login-error', friendlyError(err));
    }
  });

  $('signup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setText('signup-error', '');
    setText('signup-status', '');
    try {
      await api.signup($('signup-name').value.trim(), $('signup-email').value.trim(), $('signup-password').value);
      $('signup-form').reset();
      setText('signup-status', 'Check your email for a confirmation link.');
    } catch (err) {
      setText('signup-error', friendlyError(err));
    }
  });

  $('confirm-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = $('confirm-form').querySelector('button[type="submit"]');
    if (button.disabled) return; // a request is already running
    button.disabled = true;
    setText('confirm-error', '');
    try {
      const { user } = await api.confirm(confirmToken, $('confirm-password').value);
      $('confirm-form').reset();
      app.setUser(user);
      history.replaceState(null, '', '/account');
      show();
    } catch (err) {
      if (err.code === 'invalid_token') $('confirm-form').hidden = true;
      setText('confirm-error', friendlyError(err));
    } finally {
      button.disabled = false;
    }
  });

  $('show-signup').addEventListener('click', () => showForm('signup', true));
  $('show-login').addEventListener('click', () => showForm('login', true));

  $('btn-logout').addEventListener('click', async () => {
    try {
      await api.logout();
    } catch {
      // the session is gone either way
    }
    app.setUser(null);
    show();
  });
}

/**
 * The page behind the emailed link: nothing is confirmed until the password is posted.
 * A null token (a link that cannot be decoded) shows the invalid-link text without the form.
 */
export function showConfirm(token) {
  confirmToken = token ?? '';
  showView('confirm');
  $('confirm-form').reset();
  if (token === null) {
    $('confirm-form').hidden = true;
    setText('confirm-error', friendlyError(new ApiError(404, 'invalid_token', 'Invalid or expired link')));
    return;
  }
  $('confirm-form').hidden = false;
  setText('confirm-error', '');
  $('confirm-password').focus();
}

/** Signed out, the account page shows one form at a time: sign in (the default) or sign up. */
function showForm(which, focus = false) {
  const signup = which === 'signup';
  $('login-form').hidden = signup;
  $('signup-form').hidden = !signup;
  setText('account-title', signup ? 'Create an account' : 'Sign in');
  setText('account-lead', signup
    ? 'Sign up to protect uploads with a password and see what you shared.'
    : 'Welcome back. Sign in to protect uploads with a password and see what you shared.');
  if (focus) $(signup ? 'signup-name' : 'login-email').focus();
}

export function show() {
  showView('account');
  const user = app.user;
  $('account-out').hidden = Boolean(user);
  $('account-in').hidden = !user;
  if (!user) {
    showForm('login');
    return;
  }
  setText('account-title', 'Account');
  setText('account-lead', '');
  setText('account-name', user.name);
  setText('account-email', `(${user.email})`);
  void loadTransfers();
}

async function loadTransfers() {
  const id = ++loadId;
  setText('my-error', '');
  let transfers;
  try {
    ({ transfers } = await api.myTransfers());
  } catch (err) {
    if (id !== loadId) return;
    if (err.status === 401) {
      app.setUser(null); // the session expired
      return show();
    }
    setText('my-error', friendlyError(err));
    return;
  }
  if (id !== loadId) return;
  $('my-empty').hidden = transfers.length > 0;
  $('my-transfers').replaceChildren(...transfers.map(transferRow));
}

function transferRow(t) {
  const size = t.files.reduce((sum, f) => sum + f.size, 0);
  const names = t.files.map((f) => f.name).join(', ');
  const left = formatDuration(t.expiresAt - Date.now());
  const remove = h(
    'button',
    {
      type: 'button',
      className: 'btn small-btn',
      'aria-label': `Delete transfer ${t.key}`,
      onclick: async () => {
        if (!window.confirm(`Delete transfer ${t.key}? Its files will no longer be available.`)) return;
        remove.disabled = true;
        try {
          await api.remove(t.key);
          await loadTransfers();
        } catch (err) {
          remove.disabled = false;
          setText('my-error', friendlyError(err));
        }
      },
    },
    'Delete',
  );
  const row = fileRow(t.key, size, h('a', { href: `/${t.key}`, 'data-nav': '', className: 'btn small-btn' }, 'Open'), remove);
  row.querySelector('.name').classList.add('key-line');
  row.append(
    h(
      'span',
      { className: 'meta' },
      `${t.files.length} file${t.files.length === 1 ? '' : 's'}${t.protected ? ', password protected' : ''}. ` +
        `Expires in ${left}. ${names}`,
    ),
  );
  return row;
}
