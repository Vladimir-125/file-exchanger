import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BUFFER_HIGH,
  createPeer,
  decodeHeader,
  encodeHeader,
  memorySink,
  openSignaling,
  receiveFiles,
  RefusedError,
  sendFiles,
  wsUrl,
} from '../public/js/direct.js';

/** A fake data channel: records what it sends and lets the test fire events and messages. */
function fakeChannel() {
  const listeners = new Map<string, Set<() => void>>();
  const ch = {
    binaryType: 'blob',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    onmessage: null as ((e: { data: unknown }) => void) | null,
    sent: [] as unknown[],
    send(data: unknown) {
      ch.sent.push(typeof data === 'string' ? JSON.parse(data) : 'bin');
    },
    addEventListener(type: string, fn: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    fire(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        listeners.get(type)!.delete(fn);
        fn();
      }
    },
    listening: (type: string) => listeners.get(type)?.size ?? 0,
    /** Delivers a frame to the channel's onmessage, as the peer would. */
    deliver(data: unknown) {
      ch.onmessage?.({ data: typeof data === 'string' || data instanceof ArrayBuffer ? data : JSON.stringify(data) });
    },
  };
  return ch;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test('decodeHeader accepts text or bytes and refuses anything that is not a file header', () => {
  const header = encodeHeader({ name: 'a.txt', size: 3 });
  assert.deepEqual(decodeHeader(header), { name: 'a.txt', size: 3, mime: '' });
  assert.deepEqual(decodeHeader(new TextEncoder().encode(header)), { name: 'a.txt', size: 3, mime: '' });
  assert.equal(decodeHeader(JSON.stringify({ t: 'file', name: 'a', size: 0, mime: 42 })).mime, '');
  for (const bad of [
    { t: 'end' },
    { t: 'file', name: 1, size: 1 },
    { t: 'file', name: 'a', size: -1 },
    { t: 'file', name: 'a', size: 1.5 },
    { t: 'file', name: 'a', size: '1' },
    { t: 'file', name: 'a', size: 2 ** 53 },
    null,
  ]) {
    assert.throws(() => decodeHeader(JSON.stringify(bad)), /Bad file header|null/, JSON.stringify(bad));
  }
  assert.throws(() => decodeHeader('not json'));
});

/** Starts receiveFiles on a fake channel that has already accepted a manifest of `total` bytes. */
async function accepted(total: number) {
  const ch = fakeChannel();
  const result = receiveFiles(ch, { choose: async () => memorySink() }).then(
    (files) => ({ files }),
    (err: Error) => ({ err }),
  );
  ch.deliver({ t: 'manifest', count: 1, total });
  await tick();
  assert.deepEqual(ch.sent, [{ t: 'ready' }]);
  return { ch, result };
}

test('the receiver fails on protocol violations from the sender', async () => {
  const cases: [string, (ch: ReturnType<typeof fakeChannel>) => void, RegExp][] = [
    ['a second manifest', (ch) => ch.deliver({ t: 'manifest', count: 1, total: 4 }), /Unexpected manifest/],
    [
      'a header while a file is open',
      (ch) => (ch.deliver(encodeHeader({ name: 'a', size: 4 })), ch.deliver(encodeHeader({ name: 'b', size: 0 }))),
      /Unexpected file header/,
    ],
    [
      'end before all bytes',
      (ch) => (ch.deliver(encodeHeader({ name: 'a', size: 4 })), ch.deliver(new ArrayBuffer(2)), ch.deliver({ t: 'end' })),
      /incomplete/,
    ],
    ['end without a file', (ch) => ch.deliver({ t: 'end' }), /incomplete/],
    ['done while a file is open', (ch) => (ch.deliver(encodeHeader({ name: 'a', size: 4 })), ch.deliver({ t: 'done' })), /incomplete/],
    [
      'more bytes than the file header says',
      (ch) => (ch.deliver(encodeHeader({ name: 'a', size: 2 })), ch.deliver(new ArrayBuffer(3))),
      /Unexpected file data/,
    ],
    ['data without a file header', (ch) => ch.deliver(new ArrayBuffer(1)), /Unexpected file data/],
    ['a malformed header', (ch) => ch.deliver({ t: 'file', name: 'a', size: -5 }), /Bad file header/],
  ];
  for (const [what, act, expected] of cases) {
    const { ch, result } = await accepted(4);
    act(ch);
    const r = (await result) as { err?: Error };
    assert.ok(r.err, what);
    assert.match(r.err.message, expected, what);
    assert.equal(ch.onmessage, null, `${what}: the receiver stops listening`);
  }
});

test('the receiver ignores unknown control frames once accepted, but not before', async () => {
  const { ch, result } = await accepted(1);
  ch.deliver('not json');
  ch.deliver({ t: 'something-new' });
  ch.deliver(encodeHeader({ name: 'a', size: 1 }));
  ch.deliver(new ArrayBuffer(1));
  ch.deliver({ t: 'end' });
  ch.deliver({ t: 'done' });
  const r = (await result) as { files?: { name: string }[] };
  assert.deepEqual(r.files?.map((f) => f.name), ['a']);
  assert.deepEqual(ch.sent.at(-1), { t: 'ack' });

  const early = fakeChannel();
  const failed = receiveFiles(early).catch((e: Error) => e);
  early.deliver({ t: 'something-new' });
  assert.match(((await failed) as Error).message, /before the transfer was accepted/);
});

test('a choose that throws fails the receiver without answering ready', async () => {
  const ch = fakeChannel();
  const boom = new Error('picker failed');
  const failed = receiveFiles(ch, {
    choose: async () => {
      throw boom;
    },
  }).catch((e: unknown) => e);
  ch.deliver({ t: 'manifest', count: 1, total: 1 });
  assert.equal(await failed, boom);
  assert.deepEqual(ch.sent, []);
});

test('an unknown refuse reason is reported as declined on both sides', async () => {
  const rx = fakeChannel();
  const refused = receiveFiles(rx, { choose: async () => ({ refuse: 'whatever' as 'declined' }) }).catch((e: unknown) => e);
  rx.deliver({ t: 'manifest', count: 1, total: 1 });
  const err = (await refused) as RefusedError;
  assert.ok(err instanceof RefusedError);
  assert.equal(err.reason, 'declined');
  assert.deepEqual(rx.sent, [{ t: 'refuse', reason: 'declined' }]);

  const tx = fakeChannel();
  const sending = sendFiles(tx, [new File(['x'], 'x')]).catch((e: unknown) => e);
  tx.deliver({ t: 'refuse', reason: '<script>' });
  const sent = (await sending) as RefusedError;
  assert.ok(sent instanceof RefusedError);
  assert.equal(sent.reason, 'declined');
  assert.deepEqual(tx.sent, [{ t: 'manifest', count: 1, total: 1, largest: 1 }]); // no data after a refuse
});

test('malformed credit and an ack do not stand in for ready', async () => {
  const tx = fakeChannel();
  let accepted = false;
  const sending = sendFiles(tx, [new File(['abc'], 'a')], () => {}, () => (accepted = true));
  tx.deliver({ t: 'ack' }); // early: must not count as ready
  for (const bytes of [-1, 0, 1.5, '9', null]) tx.deliver({ t: 'credit', bytes });
  await tick();
  assert.equal(accepted, false);
  assert.equal(tx.sent.length, 1); // only the manifest
  tx.deliver({ t: 'ready' });
  await sending; // the early ack already resolved the wait for it
  assert.equal(accepted, true);
  assert.deepEqual(tx.sent.slice(1), [{ t: 'file', name: 'a', size: 3, mime: '' }, 'bin', { t: 'end' }, { t: 'done' }]);
});

test('the sender waits while the channel buffer is full and resumes on bufferedamountlow', async () => {
  const slow = fakeChannel();
  slow.bufferedAmount = BUFFER_HIGH + 1;
  const paused = sendFiles(slow, [new File([new Uint8Array(10)], 'b')]);
  assert.equal(slow.bufferedAmountLowThreshold, BUFFER_HIGH);
  slow.deliver({ t: 'ready' });
  await tick();
  assert.deepEqual(slow.sent.slice(1), [{ t: 'file', name: 'b', size: 10, mime: '' }]);
  assert.equal(slow.listening('bufferedamountlow'), 1);
  slow.bufferedAmount = 0;
  slow.fire('bufferedamountlow');
  await tick();
  assert.deepEqual(slow.sent.slice(2), ['bin', { t: 'end' }, { t: 'done' }]);
  assert.equal(slow.listening('bufferedamountlow'), 0);
  slow.deliver({ t: 'ack' });
  await paused;
});

test('a close while the sender waits for the buffer to drain rejects', async () => {
  const ch = fakeChannel();
  ch.bufferedAmount = BUFFER_HIGH + 1;
  const sending = sendFiles(ch, [new File([new Uint8Array(10)], 'b')]);
  ch.deliver({ t: 'ready' });
  await tick();
  ch.fire('close');
  await assert.rejects(sending, /connection closed/);
  assert.equal(ch.listening('bufferedamountlow'), 0);
});

test('a close before the receiver answers rejects the sender', async () => {
  const ch = fakeChannel();
  const sending = sendFiles(ch, [new File(['x'], 'x')]);
  ch.fire('close');
  await assert.rejects(sending, /connection closed/);
});

test('wsUrl follows the page scheme', () => {
  assert.equal(wsUrl({ protocol: 'https:', host: 'files.example.com' }), 'wss://files.example.com/ws');
  assert.equal(wsUrl({ protocol: 'http:', host: 'localhost:3000' }), 'ws://localhost:3000/ws');
});

/** A minimal WebSocket stand-in; `last` is the most recent instance. */
function fakeWs() {
  class WS {
    static last: WS;
    readyState = 0;
    sent: string[] = [];
    closed = false;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    private openFns: (() => void)[] = [];
    constructor(readonly url: string) {
      WS.last = this;
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.closed = true;
      this.onclose?.();
    }
    addEventListener(type: string, fn: () => void) {
      if (type === 'open') this.openFns.push(fn);
    }
    open() {
      this.readyState = 1;
      for (const fn of this.openFns.splice(0)) fn();
    }
  }
  return WS;
}

test('openSignaling delivers typed JSON messages, then closed once, and nothing after close()', () => {
  const WS = fakeWs();
  const got: unknown[] = [];
  const sig = openSignaling('ws://h/ws', (m) => got.push(m), WS);
  const ws = WS.last;
  assert.equal(ws.url, 'ws://h/ws');

  sig.send({ type: 'early' }); // not open: dropped
  sig.sendWhenOpen({ type: 'host' }); // queued until open
  assert.deepEqual(ws.sent, []);
  ws.open();
  assert.deepEqual(ws.sent, [JSON.stringify({ type: 'host' })]);
  sig.send({ type: 'signal' });
  sig.sendWhenOpen({ type: 'join' });
  assert.equal(ws.sent.length, 3);

  for (const data of ['{"type":"hosted"}', 'not json', '{"no":"type"}', 'null', '{"type":7}']) ws.onmessage!({ data });
  assert.deepEqual(got, [{ type: 'hosted' }]);

  const later: unknown[] = [];
  sig.onMessage = (m) => later.push(m); // replaceable
  ws.onclose!();
  ws.onclose!();
  assert.deepEqual(later, [{ type: 'closed' }]);

  const WS2 = fakeWs();
  const got2: unknown[] = [];
  const sig2 = openSignaling('ws://h/ws', (m) => got2.push(m), WS2);
  sig2.close();
  assert.equal(WS2.last.closed, true);
  WS2.last.onmessage!({ data: '{"type":"late"}' });
  assert.deepEqual(got2, []); // neither the late message nor `closed`
});

/** A fake RTCPeerConnection recording the calls createPeer makes. */
function fakeRtc(opts: { failRemote?: boolean } = {}) {
  class PC {
    static last: PC;
    calls: string[] = [];
    remoteDescription: unknown = null;
    localDescription: unknown = null;
    connectionState = 'new';
    onicecandidate: ((e: { candidate: unknown }) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    ondatachannel: ((e: { channel: unknown }) => void) | null = null;
    constructor(readonly config: { iceServers: unknown[] }) {
      PC.last = this;
    }
    createDataChannel(label: string, o: unknown) {
      this.calls.push(`channel:${label}:${JSON.stringify(o)}`);
      return { label };
    }
    async createOffer() {
      return { type: 'offer', sdp: 'o' };
    }
    async createAnswer() {
      return { type: 'answer', sdp: 'a' };
    }
    async setLocalDescription(d: { type: string }) {
      this.calls.push(`local:${d.type}`);
      this.localDescription = { ...d, toJSON: () => d };
    }
    async setRemoteDescription(d: { type: string }) {
      if (opts.failRemote) throw new Error('bad sdp');
      this.calls.push(`remote:${d.type}`);
      this.remoteDescription = d;
    }
    async addIceCandidate(c: { id: number }) {
      this.calls.push(`candidate:${c.id}`);
    }
    close() {
      this.calls.push('close');
      throw new Error('already closed');
    }
  }
  return PC;
}

test('createPeer: the initiator makes the channel and the offer, then applies the answer and queued candidates', async () => {
  const RTC = fakeRtc();
  const signals: unknown[] = [];
  const channels: unknown[] = [];
  let failed = 0;
  const peer = createPeer({
    iceServers: [{ urls: 'stun:x' }],
    initiator: true,
    sendSignal: (d) => signals.push(d),
    onChannel: (c) => channels.push(c),
    onFailed: () => failed++,
    RTC,
  });
  const pc = RTC.last;
  assert.deepEqual(pc.config, { iceServers: [{ urls: 'stun:x' }] });
  assert.deepEqual(channels, [{ label: 'files' }]);
  await peer.handleSignal({ candidate: { id: 1 } }); // before the answer: queued
  assert.deepEqual(signals, [{ description: { type: 'offer', sdp: 'o' } }]);
  assert.ok(!pc.calls.includes('candidate:1'));
  await peer.handleSignal({ description: { type: 'answer', sdp: 'a' } });
  await peer.handleSignal({ candidate: { id: 2 } });
  await peer.handleSignal(null); // ignored
  assert.deepEqual(pc.calls, ['channel:files:{"ordered":true}', 'local:offer', 'remote:answer', 'candidate:1', 'candidate:2']);
  assert.equal(signals.length, 1); // no answer from the initiator

  pc.onicecandidate!({ candidate: { toJSON: () => ({ c: 1 }) } });
  pc.onicecandidate!({ candidate: null }); // end of candidates: nothing to relay
  assert.deepEqual(signals.at(-1), { candidate: { c: 1 } });
  assert.equal(signals.length, 2);

  pc.connectionState = 'disconnected';
  pc.onconnectionstatechange!();
  assert.equal(failed, 0);
  pc.connectionState = 'failed';
  pc.onconnectionstatechange!();
  assert.equal(failed, 1);
  assert.doesNotThrow(() => peer.close());
});

test('createPeer: the answering side gets the channel from the offerer and answers the offer', async () => {
  const RTC = fakeRtc();
  const signals: unknown[] = [];
  const channels: unknown[] = [];
  const peer = createPeer({ initiator: false, sendSignal: (d) => signals.push(d), onChannel: (c) => channels.push(c), RTC });
  assert.deepEqual(RTC.last.config, { iceServers: [] });
  assert.deepEqual(channels, []);
  RTC.last.ondatachannel!({ channel: 'ch' });
  assert.deepEqual(channels, ['ch']);
  await peer.handleSignal({ description: { type: 'offer', sdp: 'o' } });
  assert.deepEqual(RTC.last.calls, ['remote:offer', 'local:answer']);
  assert.deepEqual(signals, [{ description: { type: 'answer', sdp: 'a' } }]);
});

test('createPeer reports a bad signal as failed and keeps handling later ones', async () => {
  const RTC = fakeRtc({ failRemote: true });
  let failed = 0;
  const peer = createPeer({ initiator: false, sendSignal: () => {}, onChannel: () => {}, onFailed: () => failed++, RTC });
  await peer.handleSignal({ description: { type: 'offer', sdp: 'x' } });
  assert.equal(failed, 1);
  await peer.handleSignal({ candidate: { id: 1 } }); // the chain is not stuck on the failure
  assert.equal(failed, 1);
});
