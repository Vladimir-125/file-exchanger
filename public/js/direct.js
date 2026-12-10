// Direct transfers: the data-channel file protocol, plus small WebRTC and signaling helpers.
// Pure: browser globals (WebSocket, RTCPeerConnection) are only looked up inside functions, so
// this module also loads in Node for tests.
//
// Protocol on one ordered RTCDataChannel (text frames are JSON):
//   sender:   {t:'manifest', count, total, largest} (largest: the biggest file's size)
//   receiver: {t:'ready'} once it has somewhere to put the files, or {t:'refuse', reason} where
//             reason is 'too_large' | 'declined' (the sender waits for this without a timeout)
//   sender:   per file: header {t:'file', name, size, mime}, binary chunks (64 KB), {t:'end'}
//             then {t:'done'}
//   receiver: {t:'credit', bytes} each time its sink has written another CREDIT_BYTES (8 MiB);
//             the sender stops sending while more than WINDOW_BYTES (32 MiB) it sent are not yet
//             credited, so a receiver writing slower than the link never holds more than that
//   receiver: {t:'ack'} once every file has arrived
// The receiver cleans peer file names and fails on data before `ready` or beyond the manifest total.

import { safeDisplayName } from './fileName.js';

export const MEMORY_LIMIT = 1024 ** 3; // the most a receiver keeps in memory without a folder to stream to
export const CHUNK_BYTES = 64 * 1024;
export const BUFFER_HIGH = 1024 * 1024; // pause sending above this, resume on bufferedamountlow
const READ_BYTES = 16 * CHUNK_BYTES; // read the file in larger blocks than it is sent
export const CREDIT_BYTES = 8 * 1024 * 1024; // the receiver credits the sender after writing this much
export const WINDOW_BYTES = 32 * 1024 * 1024; // the most the sender keeps uncredited (sent, not yet written)
// how long a finished receiver keeps its signaling socket for the sender to get the ack and leave;
// an ack on an open channel takes milliseconds, this only bounds a channel that stalled silently
export const ACK_GRACE_MS = 5_000;

export function encodeHeader({ name, size, mime }) {
  return JSON.stringify({ t: 'file', name, size, mime: mime || '' });
}

/** Parses a header frame (string or bytes); throws on anything else. */
export function decodeHeader(buf) {
  const text = typeof buf === 'string' ? buf : new TextDecoder().decode(buf);
  const h = JSON.parse(text);
  if (!h || h.t !== 'file' || typeof h.name !== 'string' || !Number.isSafeInteger(h.size) || h.size < 0) {
    throw new Error('Bad file header');
  }
  return { name: h.name, size: h.size, mime: typeof h.mime === 'string' ? h.mime : '' };
}

function control(data) {
  if (typeof data !== 'string') return null;
  try {
    const msg = JSON.parse(data);
    return msg && typeof msg.t === 'string' ? msg : null;
  } catch {
    return null;
  }
}

const closed = () => new Error('The connection closed before the transfer finished');

/** Resolves once the channel's buffer drains below its low threshold. */
function drained(channel) {
  return new Promise((resolve, reject) => {
    const done = () => {
      channel.removeEventListener('bufferedamountlow', done);
      channel.removeEventListener('close', fail);
      resolve();
    };
    const fail = () => {
      channel.removeEventListener('bufferedamountlow', done);
      reject(closed());
    };
    channel.addEventListener('bufferedamountlow', done);
    channel.addEventListener('close', fail, { once: true });
  });
}

/** The receiver turned the transfer down. `reason` is 'too_large' or 'declined'. */
export class RefusedError extends Error {
  constructor(reason) {
    super(`The receiver refused the transfer: ${reason}`);
    this.name = 'RefusedError';
    this.reason = reason;
  }
}

/** The receiver's sink failed (a folder or disk error, or memory full); `cause` is the original error. */
export class SaveError extends Error {
  constructor(cause) {
    super(`Could not save the files: ${cause?.message ?? cause}`, { cause });
    this.name = 'SaveError';
  }
}
const saving = (promise) =>
  promise.catch((err) => {
    throw new SaveError(err);
  });

/**
 * Sends `files` over an open data channel. Sends the manifest, waits (without a timeout) until the
 * receiver answers `ready` (then calls onAccepted) or `refuse` (rejects with RefusedError), streams
 * the files, and resolves when the receiver acknowledges every one. A channel close rejects.
 * onProgress(sent, total) counts bytes handed to the channel.
 */
export async function sendFiles(channel, files, onProgress = () => {}, onAccepted = () => {}) {
  const list = Array.from(files);
  const total = list.reduce((sum, f) => sum + f.size, 0);
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = BUFFER_HIGH;
  let answer;
  let credited = 0; // bytes the receiver says it has written
  let creditWait = null; // { resolve, reject } while the send loop waits for credit
  let isClosed = false;
  const answered = new Promise((resolve, reject) => {
    answer = { resolve, reject };
  });
  const acked = new Promise((resolve, reject) => {
    channel.onmessage = (e) => {
      const msg = control(e.data);
      if (msg?.t === 'ready') answer.resolve();
      else if (msg?.t === 'refuse') answer.reject(new RefusedError(msg.reason === 'too_large' ? 'too_large' : 'declined'));
      else if (msg?.t === 'ack') resolve();
      else if (msg?.t === 'credit' && Number.isSafeInteger(msg.bytes) && msg.bytes > 0) {
        credited += msg.bytes;
        creditWait?.resolve();
      }
    };
    channel.addEventListener(
      'close',
      () => {
        isClosed = true;
        creditWait?.reject(closed());
        answer.reject(closed());
        reject(closed());
      },
      { once: true },
    );
  });
  acked.catch(() => {}); // a close while still sending is reported by the send loop instead
  answered.catch(() => {}); // handled below by the await

  onProgress(0, total);
  const largest = list.reduce((max, f) => Math.max(max, f.size), 0);
  channel.send(JSON.stringify({ t: 'manifest', count: list.length, total, largest }));
  await answered;
  onAccepted();

  let sent = 0;
  for (const file of list) {
    channel.send(encodeHeader({ name: file.name, size: file.size, mime: file.type }));
    for (let offset = 0; offset < file.size; offset += READ_BYTES) {
      const block = await file.slice(offset, offset + READ_BYTES).arrayBuffer();
      for (let at = 0; at < block.byteLength; at += CHUNK_BYTES) {
        while (sent - credited >= WINDOW_BYTES) {
          if (isClosed) throw closed();
          await new Promise((resolve, reject) => (creditWait = { resolve, reject }));
          creditWait = null;
        }
        if (channel.bufferedAmount > BUFFER_HIGH) await drained(channel);
        const piece = block.slice(at, at + CHUNK_BYTES);
        channel.send(piece);
        sent += piece.byteLength;
        onProgress(sent, total);
      }
    }
    channel.send(JSON.stringify({ t: 'end' }));
  }
  channel.send(JSON.stringify({ t: 'done' }));
  await acked;
}

/**
 * A sink that keeps each file in memory and hands it over as a Blob. Fails with 'too_large' once the
 * bytes written through it exceed `limit`.
 */
export function memorySink(limit = MEMORY_LIMIT) {
  let written = 0;
  return {
    async open(meta) {
      const parts = [];
      return {
        async write(data) {
          written += data.byteLength;
          if (written > limit) throw new Error('too_large');
          parts.push(data);
        },
        async close() {
          return { blob: new Blob(parts, { type: meta.mime }) };
        },
        async abort() {
          parts.length = 0;
        },
      };
    },
  };
}

/** `a.txt` becomes `a (2).txt`, then `a (3).txt`...; returns the first name `taken` says is free. */
export async function freeName(name, taken) {
  if (!(await taken(name))) return name;
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 2; ; n++) {
    const candidate = `${base} (${n})${ext}`;
    if (!(await taken(candidate))) return candidate;
  }
}

const WRITE_BYTES = 1024 * 1024; // folderSink gathers frames into writes of about this size

/**
 * A sink that streams each file into a directory handle, never overwriting an existing file or
 * folder. Frames are gathered into ~1 MiB writes.
 */
export function folderSink(dir) {
  const exists = async (name) => {
    try {
      await dir.getFileHandle(name);
      return true;
    } catch (err) {
      if (err?.name === 'NotFoundError') return false;
      if (err?.name === 'TypeMismatchError') return true; // a folder with that name
      throw err;
    }
  };
  return {
    async open(meta) {
      const savedAs = await freeName(meta.name, exists);
      const handle = await dir.getFileHandle(savedAs, { create: true });
      const writable = await handle.createWritable();
      let pending = [];
      let pendingBytes = 0;
      const flush = async () => {
        if (!pendingBytes) return;
        const buf = new Uint8Array(pendingBytes);
        let at = 0;
        for (const part of pending) {
          buf.set(part, at);
          at += part.byteLength;
        }
        pending = [];
        pendingBytes = 0;
        await writable.write(buf);
      };
      return {
        async write(data) {
          pending.push(new Uint8Array(data));
          pendingBytes += data.byteLength;
          if (pendingBytes >= WRITE_BYTES) await flush();
        },
        async close() {
          await flush();
          await writable.close();
          return { savedAs };
        },
        async abort() {
          pending = [];
          pendingBytes = 0;
          try {
            await writable.abort();
          } finally {
            await dir.removeEntry(savedAs).catch(() => {});
          }
        },
      };
    },
  };
}

const defaultChoose = async ({ total }) => (total <= MEMORY_LIMIT ? memorySink() : { refuse: 'too_large' });

/**
 * Receives files from the channel. On the manifest, choose({ count, total, largest }) picks a sink or
 * { refuse: 'too_large' | 'declined' }; the receiver answers `ready` or `refuse` (and rejects with
 * RefusedError). onFile({ name, size, mime, ...whatever the sink's close returned }) runs as each
 * file completes; onProgress(received, total). Resolves with every file once the sender is done.
 * Fails on data before `ready`, on more bytes than announced, and on any sink error (as SaveError).
 */
export function receiveFiles(channel, { choose = defaultChoose, onFile = () => {}, onProgress = () => {} } = {}) {
  channel.binaryType = 'arraybuffer';
  return new Promise((resolve, reject) => {
    const files = [];
    let sink = null; // set once `ready` was sent
    let total = 0;
    let received = 0;
    let written = 0; // bytes the sink has written
    let creditedTo = 0; // `written` when the last credit was sent
    let seenManifest = false;
    let current = null; // { meta, writer, bytes }
    let openWriter = null; // the writer open inside the chain: set when open resolves, cleared after close
    let dead = false;
    let chain = Promise.resolve(); // serialises every sink call
    const enqueue = (fn) => {
      chain = chain.then(() => (dead ? undefined : fn())).catch(fail);
      return chain;
    };
    function fail(err) {
      if (dead) return;
      dead = true;
      channel.onmessage = null;
      chain = chain.then(() => openWriter?.abort().catch(() => {}));
      reject(err);
    }
    channel.addEventListener('close', () => dead || fail(closed()), { once: true });

    const accept = async (manifest) => {
      let choice;
      try {
        choice = await choose({ count: Number(manifest.count) || 0, total, largest: Number(manifest.largest) || 0 });
      } catch (err) {
        return fail(err);
      }
      if (dead) return;
      if (choice && choice.refuse) {
        const reason = choice.refuse === 'too_large' ? 'too_large' : 'declined';
        channel.send(JSON.stringify({ t: 'refuse', reason }));
        return fail(new RefusedError(reason));
      }
      sink = choice;
      channel.send(JSON.stringify({ t: 'ready' }));
    };

    channel.onmessage = (e) => {
      if (dead) return;
      try {
        if (typeof e.data !== 'string') {
          const bytes = e.data.byteLength;
          if (!sink || !current || current.bytes + bytes > current.meta.size || received + bytes > total) {
            throw new Error('Unexpected file data');
          }
          const cur = current;
          cur.bytes += bytes;
          received += bytes;
          const data = e.data;
          enqueue(async () => {
            await saving(cur.writer.write(data));
            written += bytes;
            if (written - creditedTo >= CREDIT_BYTES) {
              channel.send(JSON.stringify({ t: 'credit', bytes: written - creditedTo }));
              creditedTo = written;
            }
            onProgress(Math.min(received, total), total);
          });
          return;
        }
        const msg = control(e.data);
        if (msg?.t === 'manifest') {
          if (seenManifest) throw new Error('Unexpected manifest');
          seenManifest = true;
          total = Number(msg.total) || 0;
          onProgress(0, total);
          accept(msg);
        } else if (!sink) {
          throw new Error('Unexpected frame before the transfer was accepted');
        } else if (msg?.t === 'file') {
          if (current) throw new Error('Unexpected file header');
          const meta = decodeHeader(e.data);
          meta.name = safeDisplayName(meta.name);
          const cur = (current = { meta, writer: null, bytes: 0 });
          enqueue(async () => {
            const writer = await saving(sink.open(meta));
            if (dead) await writer.abort().catch(() => {});
            else cur.writer = openWriter = writer;
          });
        } else if (msg?.t === 'end') {
          if (!current || current.bytes !== current.meta.size) throw new Error('A file arrived incomplete');
          const cur = current;
          current = null;
          enqueue(async () => {
            const extra = await saving(cur.writer.close());
            cur.writer = openWriter = null;
            const file = { ...cur.meta, ...extra };
            files.push(file);
            onFile(file);
          });
        } else if (msg?.t === 'done') {
          if (current) throw new Error('A file arrived incomplete');
          enqueue(async () => {
            dead = true;
            channel.onmessage = null;
            channel.send(JSON.stringify({ t: 'ack' }));
            resolve(files);
          });
        }
      } catch (err) {
        fail(err);
      }
    };
  });
}

/**
 * What a receiver does with the first answer to its `join`: 'direct' (paired with a live sender),
 * 'busy' (someone else is receiving), else 'stored'. Every other answer, including a rate-limited
 * join, falls back to the HTTP lookup, which reports its own errors.
 */
export function joinOutcome(msg) {
  if (msg.type === 'joined') return 'direct';
  if (msg.type === 'busy') return 'busy';
  return 'stored';
}

/** The signaling endpoint for a page location. */
export function wsUrl(loc) {
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}/ws`;
}

/**
 * Opens the signaling socket. `onMessage` (replaceable later through the returned handle's
 * `onMessage`) gets every server message, then `{type:'closed'}` once when the socket ends,
 * including when it never opened. Nothing is delivered after close().
 */
export function openSignaling(url, onMessage, WS = globalThis.WebSocket) {
  const ws = new WS(url);
  let ended = false;
  const handle = {
    onMessage,
    send(msg) {
      if (ws.readyState === 1) ws.send(JSON.stringify(msg));
    },
    /** Sends once the socket is open. */
    sendWhenOpen(msg) {
      if (ws.readyState === 1) ws.send(JSON.stringify(msg));
      else ws.addEventListener('open', () => ws.send(JSON.stringify(msg)), { once: true });
    },
    close() {
      ended = true;
      ws.close();
    },
  };
  ws.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    if (!ended && msg && typeof msg.type === 'string') handle.onMessage(msg);
  };
  ws.onclose = () => {
    if (ended) return;
    ended = true;
    handle.onMessage({ type: 'closed' });
  };
  return handle;
}

/**
 * The receiver's signaling socket once every file is in. The sender learns that the transfer
 * finished from the `ack` on the data channel. A receiver that closed its socket right away would
 * make the hub send the sender `peer-left`, which can arrive before the ack and makes the sender
 * drop a finished transfer. So the socket stays open (late signals are ignored) until the hub says
 * anything else, normally `peer-left` once the sender is done, and closes then. Leaving the page
 * still closes it. After `graceMs` it closes anyway: an ack lost on a channel that stalls without
 * closing would otherwise leave the sender waiting forever, since the hub never expires a paired
 * room; the close sends the sender `peer-left`, which resets it.
 */
export function holdUntilSenderLeaves(sig, graceMs = ACK_GRACE_MS) {
  const timer = setTimeout(() => sig.close(), graceMs);
  sig.onMessage = (msg) => {
    if (msg.type === 'signal') return;
    clearTimeout(timer);
    sig.close();
  };
}

/**
 * One WebRTC peer connection carrying a single ordered data channel. The initiator (sender) makes
 * the channel and the offer; the other side gets the channel through onChannel.
 * Feed every relayed `signal` payload to handleSignal.
 */
export function createPeer({ iceServers, initiator, sendSignal, onChannel, onFailed = () => {}, RTC }) {
  const Peer = RTC ?? globalThis.RTCPeerConnection;
  const pc = new Peer({ iceServers: iceServers ?? [] });
  const pending = []; // candidates that arrived before the remote description
  let chain = Promise.resolve();

  pc.onicecandidate = (e) => {
    if (e.candidate) sendSignal({ candidate: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate });
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') onFailed();
  };

  if (initiator) {
    const channel = pc.createDataChannel('files', { ordered: true });
    onChannel(channel);
    chain = chain.then(async () => {
      await pc.setLocalDescription(await pc.createOffer());
      sendSignal({ description: pc.localDescription.toJSON ? pc.localDescription.toJSON() : pc.localDescription });
    }).catch(() => onFailed());
  } else {
    pc.ondatachannel = (e) => onChannel(e.channel);
  }

  async function apply(data) {
    if (data && data.description) {
      await pc.setRemoteDescription(data.description);
      if (data.description.type === 'offer') {
        await pc.setLocalDescription(await pc.createAnswer());
        sendSignal({ description: pc.localDescription.toJSON ? pc.localDescription.toJSON() : pc.localDescription });
      }
      while (pending.length) await pc.addIceCandidate(pending.shift());
    } else if (data && data.candidate) {
      if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
      else pending.push(data.candidate);
    }
  }

  return {
    handleSignal(data) {
      chain = chain.then(() => apply(data)).catch(() => onFailed());
      return chain;
    },
    close() {
      try {
        pc.close();
      } catch {
        // already closed
      }
    },
  };
}
