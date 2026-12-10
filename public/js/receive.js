// Receive view (stored transfers, password unlock) and the direct receiver.

import { api, fileUrl, friendlyError, zipUrl } from './api.js';
import { createPeer, folderSink, holdUntilSenderLeaves, joinOutcome, MEMORY_LIMIT, memorySink, openSignaling, receiveFiles, RefusedError, SaveError, wsUrl } from './direct.js';
import { $, countdown, fileRow, h, onLeave, progress, setText, showView } from './ui.js';
import { formatBytes } from './upload.js';

const KEY_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const JOIN_TIMEOUT_MS = 5_000; // no answer from signaling: fall back to the stored lookup
const REFUSE_CLOSE_MS = 5_000; // after refusing, how long the receiver lets the sender close first

let app;
let current = null; // key whose stored transfer the view shows

/** Normalized like the server: uppercase, no whitespace or dashes; null when it cannot be a key. */
export function normalizeKey(input, length) {
  const key = String(input).replace(/[\s-]/g, '').toUpperCase();
  if (key.length !== length) return null;
  for (const ch of key) if (!KEY_ALPHABET.includes(ch)) return null;
  return key;
}

export function init(ctx) {
  app = ctx;
  refreshConfig();
  $('key-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const key = normalizeKey($('key-input').value, app.config.keyLength);
    if (!key) return setText('receive-error', `A key has ${app.config.keyLength} letters and digits, for example K7PX3M.`);
    app.navigate(`/${key}`);
  });
  $('unlock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!current) return;
    const key = current;
    setText('receive-error', '');
    setText('receive-status', 'Checking the password...');
    try {
      const { grant, files } = await api.unlock(key, $('unlock-password').value);
      if (current !== key) return;
      $('unlock-password').value = '';
      $('unlock-form').hidden = true;
      setText('receive-status', '');
      renderFiles(key, files, grant);
    } catch (err) {
      setText('receive-status', '');
      setText('receive-error', friendlyError(err));
      $('unlock-password').select();
    }
  });
}

/** Applies `app.config` (again after it was reloaded). */
export function refreshConfig() {
  $('key-input').maxLength = app.config.keyLength + 1; // room for one separator, as in K7P-X3M
}

function resetReceive() {
  current = null;
  $('unlock-form').hidden = true;
  $('receive-box').hidden = true;
  $('receive-files').replaceChildren();
  setText('receive-status', '');
  setText('receive-error', '');
}

/** The empty key form. */
export function showForm() {
  showView('receive');
  resetReceive();
  $('key-form').hidden = false;
  $('key-input').value = '';
  $('key-input').focus();
}

/** `/<key>`: try a live direct transfer first, else the stored transfer. */
export function open(raw) {
  const key = normalizeKey(raw, app.config.keyLength);
  showView('receive');
  resetReceive();
  $('key-input').value = key ?? raw;
  if (!key) {
    setText('receive-error', 'This is not a valid key. Check it and try again.');
    return;
  }
  setText('receive-status', 'Looking up the key...');
  joinLive(key);
}

function joinLive(key) {
  let settled = false;
  let joined = false;
  const fallBack = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    sig.close();
    loadStored(key);
  };
  const timer = setTimeout(fallBack, JOIN_TIMEOUT_MS);
  const sig = openSignaling(wsUrl(location), (msg) => {
    if (settled) return;
    const outcome = joinOutcome(msg);
    if (outcome === 'direct') {
      settled = true;
      joined = true;
      clearTimeout(timer);
      receiveDirect(key, sig, msg.iceServers);
    } else if (outcome === 'busy') {
      settled = true;
      clearTimeout(timer);
      sig.close();
      setText('receive-status', '');
      setText('receive-error', 'Someone else is already receiving these files. Ask the sender to start again.');
    } else {
      // not-live, not-found, any error (rate_limited too) or the socket failed: the HTTP lookup
      // decides and reports its own 404/429
      fallBack();
    }
  });
  sig.sendWhenOpen({ type: 'join', key });
  onLeave(() => {
    settled = true;
    clearTimeout(timer);
    if (!joined) sig.close(); // a joined socket now belongs to the direct receiver
  });
}

/** Stored transfer: metadata, password prompt when protected, download links. */
export async function loadStored(key) {
  showView('receive');
  resetReceive();
  current = key;
  $('key-input').value = key;
  setText('receive-status', 'Looking up the key...');
  let view;
  try {
    view = await api.lookup(key);
  } catch (err) {
    if (current !== key) return;
    setText('receive-status', '');
    setText('receive-error', friendlyError(err));
    return;
  }
  if (current !== key) return;
  setText('receive-status', '');
  setText('receive-key', `Key ${view.key}`);
  $('receive-box').hidden = false;
  countdown($('receive-expiry'), view.expiresAt);
  if (view.files) {
    renderFiles(key, view.files);
  } else {
    $('receive-zip').hidden = true;
    $('unlock-form').hidden = false;
    $('unlock-password').focus();
  }
}

function renderFiles(key, files, grant) {
  $('receive-box').hidden = false;
  $('receive-files').replaceChildren(
    ...files.map((f) =>
      fileRow(
        f.name,
        f.size,
        h('a', { className: 'btn small-btn', href: fileUrl(key, f.fileId, grant), download: f.name, 'aria-label': `Download ${f.name}` }, 'Download'),
      ),
    ),
  );
  const zip = $('receive-zip');
  zip.href = zipUrl(key, grant);
  zip.download = `${key}.zip`;
  zip.hidden = files.length < 2;
}

/** Direct receiver: answer the sender's offer and collect files from the data channel. */
function receiveDirect(key, sig, iceServers) {
  showView('direct');
  $('direct-sender').hidden = true;
  $('direct-fallback').hidden = true;
  $('direct-progress').hidden = true;
  $('direct-files').replaceChildren();
  $('direct-folder').hidden = true;
  setText('direct-error', '');
  setText('direct-note', '');
  setText('direct-status', 'Connected to the sender. Setting up a direct connection...');

  let phase = 'connecting'; // connecting -> receiving -> done; or refused / failed / switched
  const urls = [];
  const onProgress = progress('direct-bar', 'direct-progress-text', 'Received');
  // while files are coming in, closing the tab would leave a partial file: ask first
  const guard = (e) => {
    e.preventDefault();
    e.returnValue = '';
  };
  const unguard = () => window.removeEventListener('beforeunload', guard);
  const fail = (text) => {
    if (phase === 'done' || phase === 'switched') return;
    phase = 'failed';
    unguard();
    $('direct-folder').hidden = true;
    setText('direct-status', '');
    setText('direct-error', text);
    sig.close();
    peer.close();
  };

  let folderUsed = false;
  let refusalNote = '';
  let uploadable = true; // whether the sender could upload the files instead (by the manifest's count, total, largest)
  const tooBigToUpload = 'They are also too large to upload, so the sender has to split them into smaller transfers.';
  // Where to put the files: memory when they fit, else a folder the receiver picks, else a refusal.
  const chooseSink = ({ count, total, largest }) => {
    uploadable =
      total <= app.config.maxTransferBytes &&
      count <= app.config.maxFilesPerTransfer &&
      largest <= app.config.maxFileBytes;
    if (total <= MEMORY_LIMIT) return memorySink();
    const size = formatBytes(total);
    if (!window.showDirectoryPicker) {
      refusalNote = `These files total ${size}, more than this browser can receive directly. ${
        uploadable ? 'The sender can upload them instead.' : tooBigToUpload
      }`;
      return { refuse: 'too_large' };
    }
    return new Promise((resolve) => {
      const close = () => {
        $('direct-folder').hidden = true;
        $('btn-direct-folder').onclick = null;
        $('btn-direct-decline').onclick = null;
      };
      setText('direct-folder-text', `These files total ${size}. Choose a folder to save them in; nothing there is overwritten.`);
      setText('direct-error', '');
      setText('direct-status', 'Waiting for you to choose where to save the files...');
      $('direct-folder').hidden = false;
      $('btn-direct-folder').onclick = async () => {
        const button = $('btn-direct-folder');
        button.disabled = true; // one picker at a time
        let dir;
        try {
          dir = await window.showDirectoryPicker({ mode: 'readwrite' });
        } catch (err) {
          if (phase !== 'receiving') return; // the session ended while the dialog was open
          button.disabled = false;
          if (err?.name !== 'AbortError') setText('direct-error', 'Could not open that folder. Choose another one or decline.');
          return; // the prompt stays up
        }
        button.disabled = false;
        if (phase !== 'receiving') return; // the session ended while the dialog was open: nothing to write to
        setText('direct-error', '');
        close();
        folderUsed = true;
        setText('direct-status', 'Receiving...');
        resolve(folderSink(dir));
      };
      $('btn-direct-decline').onclick = () => {
        close();
        refusalNote = uploadable ? '' : `You declined. ${tooBigToUpload}`;
        resolve({ refuse: 'declined' });
      };
      $('btn-direct-folder').focus();
    });
  };
  // The receiver said no: only the peer goes, the signaling socket stays for switch-to-download.
  const refused = () => {
    if (phase !== 'receiving' && phase !== 'connecting') return;
    phase = 'refused';
    unguard();
    // closing at once can drop the refuse frame still queued on the channel; the sender closes the
    // connection when it handles the refusal, this only covers a sender that never does
    setTimeout(() => peer.close(), REFUSE_CLOSE_MS);
    $('direct-progress').hidden = true;
    setText('direct-note', refusalNote);
    setText('direct-status', uploadable ? 'Waiting for the sender to upload the files instead...' : '');
  };

  const peer = createPeer({
    iceServers,
    initiator: false,
    sendSignal: (data) => sig.send({ type: 'signal', data }),
    // the sender is offered an upload instead; the socket stays open for its switch-to-download
    onFailed: () =>
      phase === 'connecting' &&
      setText('direct-status', 'Could not connect directly. Waiting for the sender to upload the files instead...'),
    onChannel: (channel) => {
      channel.onopen = () => {
        phase = 'receiving';
        window.addEventListener('beforeunload', guard);
        $('direct-progress').hidden = false;
        setText('direct-status', 'Receiving...');
      };
      receiveFiles(channel, {
        choose: chooseSink,
        onFile: (file) => {
          let extra;
          if (file.savedAs) {
            extra = h('span', { className: 'muted small' }, `Saved as ${file.savedAs}`);
          } else {
            const url = URL.createObjectURL(file.blob);
            urls.push(url);
            extra = h('a', { className: 'btn small-btn', href: url, download: file.name, 'aria-label': `Save ${file.name}` }, 'Save');
          }
          $('direct-files').append(fileRow(file.name, file.size, extra));
        },
        onProgress,
      }).then(
        () => {
          phase = 'done';
          unguard();
          setText('direct-status', folderUsed ? 'All files were saved to the folder.' : 'All files received. Save them before leaving this page.');
          holdUntilSenderLeaves(sig); // closing now could let peer-left reach the sender before the ack
        },
        (err) => {
          if (err instanceof RefusedError) return refused();
          if (!(err instanceof SaveError)) return fail('The connection dropped before every file arrived.');
          if (err.cause?.message === 'too_large') return fail('The files are too large to keep in this browser.');
          fail(folderUsed ? 'Could not save the files to the folder.' : 'Could not keep the files in this browser.');
        },
      );
    },
  });

  sig.onMessage = (msg) => {
    if (msg.type === 'signal') peer.handleSignal(msg.data);
    else if (msg.type === 'switch-to-download') {
      phase = 'switched'; // the sender uploaded the files instead: they are a stored transfer now
      unguard();
      loadStored(String(msg.key));
    } else if (msg.type === 'peer-left') fail('The sender left before the transfer finished.');
    else if (msg.type === 'expired') fail('The sender is no longer available.');
    else if (msg.type === 'closed' && phase === 'connecting') fail('Lost the connection to the server.');
  };

  $('btn-direct-cancel').onclick = () => app.navigate('/receive');
  onLeave(() => {
    if (phase !== 'done') phase = 'failed';
    unguard();
    $('direct-folder').hidden = true;
    $('btn-direct-folder').onclick = null;
    $('btn-direct-folder').disabled = false;
    $('btn-direct-decline').onclick = null;
    setText('direct-note', '');
    sig.close();
    peer.close();
    for (const url of urls) URL.revokeObjectURL(url);
  });
}
