// Types for direct.js, so TypeScript tests can import the plain JS module.

export type FileMeta = { name: string; size: number; mime: string };
export type ReceivedFile = FileMeta & { blob?: Blob; savedAs?: string };

/** The parts of RTCDataChannel the protocol uses. */
export type ChannelLike = {
  binaryType: string;
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  onmessage: ((e: { data: unknown }) => void) | null;
  send(data: string | ArrayBuffer): void;
  addEventListener(type: string, fn: () => void, opts?: unknown): void;
  removeEventListener(type: string, fn: () => void): void;
};

export const CHUNK_BYTES: number;
export const BUFFER_HIGH: number;
/** The receiver sends {t:'credit', bytes} each time its sink has written this many more bytes. */
export const CREDIT_BYTES: number;
/** The sender pauses while more than this many sent bytes are not yet credited. */
export const WINDOW_BYTES: number;
export function encodeHeader(meta: { name: string; size: number; mime?: string }): string;
export function decodeHeader(buf: string | ArrayBuffer | ArrayBufferView): FileMeta;
export type RefuseReason = 'too_large' | 'declined';
export class RefusedError extends Error {
  reason: RefuseReason;
  constructor(reason: RefuseReason);
}
/** The receiver's sink failed; `cause` is the original error. */
export class SaveError extends Error {
  constructor(cause: unknown);
}
export type Writer = {
  write(data: ArrayBuffer): Promise<void>;
  close(): Promise<object>;
  abort(): Promise<void>;
};
export type Sink = { open(meta: FileMeta): Promise<Writer> };
export const MEMORY_LIMIT: number;
export function memorySink(limit?: number): Sink;
export function folderSink(dir: unknown): Sink;
export function freeName(name: string, taken: (n: string) => Promise<boolean>): Promise<string>;
export function sendFiles(
  channel: ChannelLike,
  files: ArrayLike<Blob & { name: string }> | Iterable<Blob & { name: string }>,
  onProgress?: (sent: number, total: number) => void,
  onAccepted?: () => void,
): Promise<void>;
export function receiveFiles(
  channel: ChannelLike,
  opts?: {
    choose?: (manifest: { count: number; total: number; largest: number }) => Promise<Sink | { refuse: RefuseReason }>;
    onFile?: (file: ReceivedFile) => void;
    onProgress?: (received: number, total: number) => void;
  },
): Promise<ReceivedFile[]>;
export function joinOutcome(msg: { type: string; [k: string]: unknown }): 'direct' | 'busy' | 'stored';
export function wsUrl(loc: { protocol: string; host: string }): string;
export function openSignaling(
  url: string,
  onMessage: (msg: { type: string; [k: string]: unknown }) => void,
  WS?: unknown,
): {
  onMessage: (msg: { type: string; [k: string]: unknown }) => void;
  send(msg: object): void;
  sendWhenOpen(msg: object): void;
  close(): void;
};
/** How long a finished receiver keeps its signaling socket for the sender to leave first. */
export const ACK_GRACE_MS: number;
export function holdUntilSenderLeaves(
  sig: { onMessage: (msg: { type: string; [k: string]: unknown }) => void; close(): void },
  graceMs?: number,
): void;
export function createPeer(opts: {
  iceServers?: unknown[];
  initiator: boolean;
  sendSignal: (data: unknown) => void;
  onChannel: (channel: RTCDataChannel) => void;
  onFailed?: () => void;
  RTC?: unknown;
}): { handleSignal(data: unknown): Promise<void>; close(): void };
