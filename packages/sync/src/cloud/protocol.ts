/**
 * Cloud sync wire contract (ADR-026). Shared by the `cloud` transport in the apps and the tenant
 * Durable Object in the cloud reader Worker. Everything a device uploads is an ENVELOPE: a small
 * cleartext header the server needs for routing and ordering, then AES-256-GCM ciphertext the
 * server cannot read. The header bytes are the AES-GCM additional data, so the server cannot change
 * a single field of it (tenant, device, seq range, direction, key id, nonce) without the receiving
 * device noticing.
 *
 * Constants, types and pure parsing only: no key, no network.
 */

export const PHARMACY_RESET_MAX_BYTES = 1024 * 1024;

export const SYNC_PATHS = {
  prefix: '/v1/sync/',
  push: '/v1/sync/push',
  pull: '/v1/sync/pull',
  heads: '/v1/sync/heads',
  /** `GET held?seq=N`: the caller's own batch holding seq N (checking an overlap). */
  held: '/v1/sync/held',
  /** `/v1/sync/blob/<key>` */
  blob: '/v1/sync/blob/',
  /** A single-use ticket for the WebSocket (a browser cannot send headers on a WebSocket). */
  ticket: '/v1/sync/ticket',
  /** `GET /v1/sync/ws?t=<licenceId>&ticket=<ticket>` */
  ws: '/v1/sync/ws',
  /** Long-poll fallback: answers when the tenant's cursor passes `after`, or after a timeout. */
  wait: '/v1/sync/wait',
  /** A device the vendor just added fetches the newest licence revision (it has none listing it). */
  licence: '/v1/sync/licence',
  /** An authenticated till registers a pairing token (its hash) for that fetch. */
  pairing: '/v1/sync/pairing',
  /** An authenticated till asks what became of its pairing token (claimed, used, refused others). */
  pairingStatus: '/v1/sync/pairing/status',
  /** The vendor's tool asks whether a device with this key claimed a pairing code (no licence). */
  pairingCheck: '/v1/sync/pairing/check',
  /** Anyone may hand the relay a newer vendor-signed licence revision (cuts off removed devices). */
  revision: '/v1/sync/revision',
  /** `compact/begin`, `compact/part?id=`, `compact/commit?id=`: replace the history with a base. */
  compact: '/v1/sync/compact/',
  /**
   * Delete the pharmacy's whole cloud copy (tills push again to rebuild it). It runs 24 hours
   * after it is asked for, unless a till cancels it (`wipeCancel`); every pull shows it meanwhile.
   */
  wipe: '/v1/sync/wipe',
  /** `POST wipe/cancel`: cancel a wipe that is waiting. */
  wipeCancel: '/v1/sync/wipe/cancel',
  reset: '/v1/sync/reset',
  /** `GET blobs?prefix=`: names, writers and versions of stored blobs (no content). */
  blobs: '/v1/sync/blobs',
  /** `POST removal`: an owner's signed notice removing a device (ADR-026); it is blocked at once. */
  removal: '/v1/sync/removal',
  /** `POST removal/ask`: ask a broken or replaced device to send everything, then retire. */
  removalAsk: '/v1/sync/removal/ask',
  /** `POST removal/status`: where a removal stands (removed with its notice, waiting, none). */
  removalStatus: '/v1/sync/removal/status',
  /** `GET rekey?from=<kid>`: the signed key handoffs from that key id on (ADR-026, part c). */
  rekey: '/v1/sync/rekey',
  /** `POST removal/request`: a newer device asks to remove an older one (24-hour wait). */
  removalRequest: '/v1/sync/removal/request',
  /** `POST removal/cancel`: cancel a pending request to remove a device. */
  removalCancel: '/v1/sync/removal/cancel',
} as const;

/** The device proof on every sync request signs this purpose (so a reading proof is useless here). */
export const SYNC_PROOF_PURPOSE = 'dawa-sync-v1';
/** The producing device signs each op batch for this purpose (verified by the receiving devices). */
export const SYNC_BATCH_SIG_PURPOSE = 'dawa-sync-batch-v1';
/** The writing device signs each blob (snapshot) for this purpose. */
export const SYNC_BLOB_SIG_PURPOSE = 'dawa-sync-blob-v1';
/** What a device signs to fetch the newest licence revision that lists it. */
export const SYNC_LICENCE_PURPOSE = 'dawa-sync-licence-v1';
/** The licence feature that enables cloud sync (the staging test licence does not need it). */
export const CLOUD_SYNC_FEATURE = 'cloud-sync';

export const SYNC_LICENCE_HEADER = 'x-dawa-licence';
export const SYNC_DEVICE_HEADER = 'x-dawa-device';
/**
 * The sync key id. The production relay ignores it; for the public test licence (staging) it
 * picks the object, so testers who paired separately never share (and pin) one test tenant.
 */
export const SYNC_KID_HEADER = 'x-dawa-kid';

const MAX_BATCH_BYTES = 1024 * 1024;
const MAX_HEADER_BYTES = 1024;

export const SYNC_LIMITS = {
  /** One sealed op batch (header + ciphertext). */
  maxBatchBytes: MAX_BATCH_BYTES,
  /** Ops per batch. */
  maxOpsPerBatch: 500,
  /** One sealed blob (a snapshot for bootstrapping a new device). */
  maxBlobBytes: 32 * 1024 * 1024,
  /** Blobs kept per tenant. */
  maxBlobs: 64,
  /** The cleartext envelope header. */
  maxHeaderBytes: MAX_HEADER_BYTES,
  /** The licence header (base64url of the signed licence JSON). */
  maxLicenceHeaderBytes: 24 * 1024,
  /** Batches returned by one pull page, and their total size. */
  pullPageBatches: 64,
  pullPageBytes: 4 * 1024 * 1024,
  /** Largest `limit` (ops) a pull may ask for. */
  maxPullOps: 10_000,
  /** Long-poll wait. */
  waitMs: 25_000,
  /**
   * An op batch's plaintext, before any compression: the ONE limit both ends use (R2-P2). A writer
   * refuses to seal more (the run is split instead), and a reader refuses to inflate more, so no
   * batch a writer seals is one a reader turns away. It leaves room in `maxBatchBytes` for the
   * header, the framing (6 bytes), the tag (16) and DEFLATE's worst case on data that does not
   * compress (zlib's bound is under 400 bytes per MB), so a batch at the limit is also one the
   * relay takes, compressed or not.
   */
  maxBatchPlainBytes: MAX_BATCH_BYTES - MAX_HEADER_BYTES - 22 - 1024,
} as const;

/**
 * Envelope versions. 1: the plaintext as is. 2 (op batches only): the plaintext is compressed
 * before it is sealed, and the header says how (`z`, R2-P2). A device writes 2 only once every
 * till on the licence has said it reads 2 (`SYNC_READER_VERSION`, reported with `heads`).
 */
export const ENVELOPE_PLAIN = 1;
export const ENVELOPE_COMPRESSED = 2;
/** `z` in a version-2 header: raw DEFLATE (`deflate-raw`), the only one so far. */
export const COMPRESSION_DEFLATE_RAW = 1;
/** The newest envelope version this code reads. */
export const SYNC_READER_VERSION = 2;

export const ENVELOPE_MAGIC = 'DWS1';
const MAGIC_BYTES = new TextEncoder().encode(ENVELOPE_MAGIC);

/**
 * Direction of an envelope. Everything sealed today is written by one device for the whole tenant
 * ("up"). It is in the additional data so that any later message kind addressed the other way
 * (server or one device to another) can never be mistaken for, or replayed as, one of these.
 */
export type SyncDirection = 'up';

interface HeaderBase {
  /** Tenant: the licence id. */
  t: string;
  /** Device that sealed it. */
  d: string;
  dir: SyncDirection;
  /** Key id: 16 hex characters derived from the sync key (a wrong key is reported as such). */
  kid: string;
  /** AES-GCM nonce, base64url of 12 random bytes. */
  iv: string;
}

export interface BatchHeader extends HeaderBase {
  /** 1, or 2 when the plaintext is compressed (`z`). */
  v: 1 | 2;
  kind: 'ops';
  /** First and last seq of the device's ops inside. */
  f: number;
  to: number;
  /** Op count (always `to - f + 1`). */
  n: number;
  /**
   * `prevHash` of the first op and `hash` of the last (hex). Hashes reveal nothing about content;
   * they let the server continue each device's chain by seq AND hash, and tell a re-sent batch
   * from a different one (a fork) although every sealing uses a fresh nonce.
   */
  p: string;
  h: string;
  /**
   * The ops the sender holds scrubbed (an erased patient's, ADR-024): a bitmap, base64url, one
   * bit per op from `f` (bit i of byte i>>3, low bit first). Absent when none. The relay refuses
   * a batch that covers an op it recorded as erased without marking it: a till that has not yet
   * ingested the erasure cannot upload the original again. (The first form, an array of offsets,
   * is still read.) Self-declared by the sender: it stops a lagging honest till, not a hostile one.
   */
  sc?: string | number[];
  /**
   * Version 2 only, and then always: how the plaintext was compressed before it was sealed
   * (`COMPRESSION_DEFLATE_RAW`). The header is the additional data, so this cannot be stripped or
   * changed without the batch failing to open.
   */
  z?: 1;
}

export interface BlobHeader extends HeaderBase {
  v: 1;
  kind: 'blob';
  key: string;
  /** The writer's version (a snapshot's cursor or time): the server never lets it go down. */
  ver: number;
}

export type EnvelopeHeader = BatchHeader | BlobHeader;

export const LICENCE_ID_RE = /^lic_[A-Za-z0-9]{6,40}$/;
/** Device ids are licence device ids (1 to 100 characters); no control characters. */
export const DEVICE_ID_RE = /^[\x21-\x7e]{1,100}$/;
export const KID_RE = /^[0-9a-f]{16}$/;
const IV_RE = /^[A-Za-z0-9_-]{16}$/;
/** `snapshot/<device>`, `photo/<id>`: up to three segments, no dot-only segment. */
export const BLOB_KEY_RE =
  /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]{1,64}(?:\/[A-Za-z0-9._-]{1,64}){0,2}$/;
/** A server cursor: a decimal integer (0 = before everything). */
/**
 * A server cursor: `0` (before everything) or `<epoch>:<n>`. The epoch is minted by the relay when
 * it first stores anything, so a cursor from another relay (re-created, or another environment)
 * is recognised as foreign (`409 cursor_ahead`) instead of silently skipping batches.
 */
export const CURSOR_RE = /^(0|[0-9a-f]{16}:(0|[1-9]\d{0,14}))$/;

export interface ParsedCursor {
  epoch: string | null;
  n: number;
}

export function parseCursor(text: string): ParsedCursor | null {
  if (!CURSOR_RE.test(text)) return null;
  if (text === '0') return { epoch: null, n: 0 };
  const [epoch, n] = text.split(':') as [string, string];
  return { epoch, n: Number(n) };
}

export function formatCursor(epoch: string, n: number): string {
  return `${epoch}:${String(n)}`;
}

/**
 * True when cursor `a` is news after `b`: further on in the same epoch, or from another epoch
 * (the relay was re-created; pulling then answers `cursor_ahead` and the reader starts over).
 */
export function cursorAfter(a: string, b: string | null): boolean {
  const pa = parseCursor(a);
  if (!pa) return false;
  const pb = b === null ? null : parseCursor(b);
  if (!pb || pb.epoch === null) return pa.n > 0;
  if (pa.epoch !== pb.epoch) return true;
  return pa.n > pb.n;
}

const HASH_RE = /^[0-9a-f]{64}$/;
const isSeq = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 1;

/** Checks the shape of a parsed header. Returns null when anything is off. */
export function validateHeader(h: unknown): EnvelopeHeader | null {
  if (typeof h !== 'object' || h === null || Array.isArray(h)) return null;
  const o = h as Record<string, unknown>;
  if (
    !(o.v === ENVELOPE_PLAIN || (o.v === ENVELOPE_COMPRESSED && o.kind === 'ops')) ||
    typeof o.t !== 'string' ||
    !LICENCE_ID_RE.test(o.t) ||
    typeof o.d !== 'string' ||
    !DEVICE_ID_RE.test(o.d) ||
    o.dir !== 'up' ||
    typeof o.kid !== 'string' ||
    !KID_RE.test(o.kid) ||
    typeof o.iv !== 'string' ||
    !IV_RE.test(o.iv)
  ) {
    return null;
  }
  if (o.kind === 'ops') {
    if (!isSeq(o.f) || !isSeq(o.to) || !Number.isSafeInteger(o.n)) return null;
    if (o.to < o.f || o.n !== o.to - o.f + 1 || o.n > SYNC_LIMITS.maxOpsPerBatch) return null;
    if (typeof o.p !== 'string' || !HASH_RE.test(o.p)) return null;
    if (typeof o.h !== 'string' || !HASH_RE.test(o.h)) return null;
    if (o.sc !== undefined && validScrubbed(o.sc, o.n) === null) return null;
    // Version 2 says how it is compressed; version 1 never does.
    if (o.v === ENVELOPE_COMPRESSED ? o.z !== COMPRESSION_DEFLATE_RAW : o.z !== undefined) {
      return null;
    }
    const keys = Object.keys(o)
      .filter((k) => k !== 'sc' && k !== 'z')
      .sort()
      .join(',');
    if (keys !== 'd,dir,f,h,iv,kid,kind,n,p,t,to,v') return null;
    return o as unknown as BatchHeader;
  }
  if (o.kind === 'blob') {
    if (typeof o.key !== 'string' || !BLOB_KEY_RE.test(o.key)) return null;
    const keys = Object.keys(o).sort().join(',');
    if (!Number.isSafeInteger(o.ver) || (o.ver as number) < 0) return null;
    if (keys !== 'd,dir,iv,key,kid,kind,t,v,ver') return null;
    return o as unknown as BlobHeader;
  }
  return null;
}

/** `DWS1 | u16 big-endian header length | header JSON | ciphertext`. */
export function encodeEnvelope(headerBytes: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  if (headerBytes.length > SYNC_LIMITS.maxHeaderBytes) throw new Error('Envelope header too large');
  const out = new Uint8Array(6 + headerBytes.length + ciphertext.length);
  out.set(MAGIC_BYTES, 0);
  out[4] = (headerBytes.length >> 8) & 0xff;
  out[5] = headerBytes.length & 0xff;
  out.set(headerBytes, 6);
  out.set(ciphertext, 6 + headerBytes.length);
  return out;
}

export interface ParsedEnvelope {
  header: EnvelopeHeader;
  /** The exact header bytes: the AES-GCM additional data. */
  headerBytes: Uint8Array;
  ciphertext: Uint8Array;
}

/** Parses an envelope's framing and header (no decryption). Null when malformed. */
export function parseEnvelope(bytes: Uint8Array): ParsedEnvelope | null {
  if (bytes.length < 6) return null;
  for (let i = 0; i < 4; i++) if (bytes[i] !== MAGIC_BYTES[i]) return null;
  const len = ((bytes[4] ?? 0) << 8) | (bytes[5] ?? 0);
  if (len < 2 || len > SYNC_LIMITS.maxHeaderBytes || bytes.length < 6 + len) return null;
  const headerBytes = bytes.subarray(6, 6 + len);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(headerBytes));
  } catch {
    return null;
  }
  const header = validateHeader(parsed);
  if (!header) return null;
  const ciphertext = bytes.subarray(6 + len);
  // AES-GCM's 16-byte tag plus at least one byte of plaintext.
  if (ciphertext.length < 17) return null;
  return { header, headerBytes, ciphertext };
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (const b of digest) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/** The blob name of a device's head beacon: `beacon/` + the first 32 hex of sha256(deviceId). */
export async function beaconKeyFor(deviceId: string): Promise<string> {
  return `beacon/${(await sha256Hex(deviceId)).slice(0, 32)}`;
}

/**
 * What the device proof on a sync request is bound to: the method, the path with its query, and
 * the body. A captured proof is therefore useless for any other request, and single-use anyway.
 */
export async function syncRequestBinding(
  method: string,
  pathAndQuery: string,
  body: Uint8Array,
): Promise<string> {
  return sha256Hex(
    `dawa-sync-req-v1\n${method.toUpperCase()}\n${pathAndQuery}\n${await sha256Hex(body)}`,
  );
}

/** What a batch signature is bound to (the hash chain commits to everything in between). */
export async function batchSignatureBinding(input: {
  tenant: string;
  deviceId: string;
  fromSeq: number;
  toSeq: number;
  firstPrevHash: string;
  lastHash: string;
}): Promise<string> {
  return sha256Hex(
    [
      'dawa-sync-batch-v1',
      input.tenant,
      input.deviceId,
      String(input.fromSeq),
      String(input.toSeq),
      input.firstPrevHash,
      input.lastHash,
    ].join('\n'),
  );
}

/** The offsets an `sc` field marks, or null when it is malformed (or marks none). */
function validScrubbed(sc: unknown, n: number): number[] | null {
  let out: number[] = [];
  if (typeof sc === 'string') {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(sc)) return null;
    let bytes: Uint8Array;
    try {
      bytes = fromB64u(sc);
    } catch {
      return null;
    }
    // Canonical: exactly this many bytes, and the same text they encode to (no stray padding bits).
    if (bytes.length !== Math.ceil(n / 8) || toB64u(bytes) !== sc) return null;
    for (let i = 0; i < bytes.length * 8; i++) {
      if (((bytes[i >> 3] ?? 0) >> (i & 7)) & 1) {
        if (i >= n) return null;
        out.push(i);
      }
    }
  } else if (Array.isArray(sc)) {
    if (
      !sc.every(
        (x, i) =>
          Number.isSafeInteger(x) &&
          (x as number) >= 0 &&
          (x as number) < n &&
          (i === 0 || (x as number) > (sc[i - 1] as number)),
      )
    ) {
      return null;
    }
    out = sc as number[];
  } else {
    return null;
  }
  return out.length > 0 ? out : null;
}

/** The offsets (from `f`) of the ops a batch header marks as scrubbed. */
export function scrubbedOffsetsOf(h: BatchHeader): number[] {
  return h.sc === undefined ? [] : (validScrubbed(h.sc, h.n) ?? []);
}

/** The `sc` bitmap for `offsets` of a batch of `n` ops (undefined when there are none). */
export function encodeScrubbed(offsets: readonly number[], n: number): string | undefined {
  if (offsets.length === 0) return undefined;
  const bytes = new Uint8Array(Math.ceil(n / 8));
  for (const i of offsets) bytes[i >> 3] = (bytes[i >> 3] ?? 0) | (1 << (i & 7));
  return toB64u(bytes);
}

// ---- Base64url (R2-P1) ----------------------------------------------------------------------
// Pull pages, held batches and the link relay run through these on every request. The old
// `String.fromCharCode(...32k-element spread)` cost 155-263 ms of CPU per 4 MB. These use what the
// runtime has, fastest first: `Uint8Array.prototype.toBase64` / `Uint8Array.fromBase64` (current
// browsers, the desktop webview), `Buffer` (Node, the Worker and Durable Object under
// `nodejs_compat`), then `String.fromCharCode.apply` on 4 KiB chunks with `btoa`/`atob`. Decoding
// is exactly as strict as before on every path: base64url, no padding, no whitespace, a length
// base64 can have. The same code is in `@dawa/cloud-reading` (base64.ts); neither package depends
// on the other.

type Alphabet = 'base64' | 'base64url';

interface NativeEncode {
  toBase64?: (options?: { alphabet?: Alphabet; omitPadding?: boolean }) => string;
}
type NativeDecode = (
  text: string,
  options?: { alphabet?: Alphabet; lastChunkHandling?: 'loose' | 'strict' | 'stop-before-partial' },
) => Uint8Array;
interface BufferLike {
  from(
    data: ArrayBufferLike,
    byteOffset?: number,
    length?: number,
  ): { toString(enc: string): string };
  from(text: string, encoding: string): Uint8Array;
}

const nativeDecode = (Uint8Array as unknown as { fromBase64?: NativeDecode }).fromBase64;
const NodeBuffer = (globalThis as { Buffer?: BufferLike }).Buffer;

const B64URL_RE = /^[A-Za-z0-9_-]*$/;
const CHUNK = 0x1000;

function viaBtoa(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(
      String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]),
    );
  }
  return btoa(parts.join(''));
}

/** Base64url without padding. */
export function toB64u(bytes: Uint8Array): string {
  const native = (bytes as NativeEncode).toBase64;
  if (typeof native === 'function') {
    return native.call(bytes, { alphabet: 'base64url', omitPadding: true });
  }
  if (NodeBuffer) {
    return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
  }
  return viaBtoa(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function notB64u(): Error {
  return new Error('Not base64url');
}

/** Base64url without padding; throws "Not base64url" for anything else. */
export function fromB64u(text: string): Uint8Array {
  // A base64 text never leaves one character over (this is also what makes the length check
  // below exact).
  if (text.length % 4 === 1) throw notB64u();
  if (nativeDecode) {
    let out: Uint8Array;
    try {
      out = nativeDecode(text, { alphabet: 'base64url', lastChunkHandling: 'loose' });
    } catch {
      throw notB64u();
    }
    // The native decoder skips whitespace and takes `=` padding: either leaves fewer bytes than
    // the text's length gives, so this refuses both, as the other paths do.
    if (out.length !== Math.floor((text.length * 3) / 4)) throw notB64u();
    return out;
  }
  if (!B64URL_RE.test(text)) throw notB64u();
  if (NodeBuffer) return new Uint8Array(NodeBuffer.from(text, 'base64url'));
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  let bin: string;
  try {
    bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  } catch {
    throw notB64u();
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Proof that a joining device holds the pairing token from the QR, without sending the token
 * (#88): HMAC-SHA256 keyed with the token's SHA-256 (what the relay stores) over the request's
 * licence, device and nonce. Lowercase hex.
 */
export async function pairingMac(
  tokenHashHex: string,
  licenceId: string,
  deviceId: string,
  nonce: string,
): Promise<string> {
  return hmacWithTokenHash(tokenHashHex, `dawa-pairing-v1|${licenceId}|${deviceId}|${nonce}`);
}

/**
 * Proof, carried in a device's activation request, that it scanned a live pairing code of this
 * pharmacy (#88): HMAC-SHA256 keyed with the token's SHA-256 over the licence, the device and its
 * public key. The vendor's signing tool asks the relay (`pairing/check`) whether this device, with
 * this key, claimed a code it checks against, before it signs the device into the licence.
 */
export async function pairingJoinProof(
  tokenHashHex: string,
  licenceId: string,
  deviceId: string,
  pubKey: string,
): Promise<string> {
  return hmacWithTokenHash(tokenHashHex, `dawa-join-v1|${licenceId}|${deviceId}|${pubKey}`);
}

async function hmacWithTokenHash(tokenHashHex: string, message: string): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(tokenHashHex)) throw new Error('Not a pairing token hash');
  const keyBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) keyBytes[i] = parseInt(tokenHashHex.slice(i * 2, i * 2 + 2), 16);
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Error codes the sync endpoints answer with (`{ error: { code, message, ... } }`). */
export type SyncErrorCode =
  | 'invalid_request'
  | 'licence_invalid'
  | 'not_entitled'
  | 'wrong_tenant'
  | 'wrong_device'
  | 'wrong_key'
  | 'seq_gap'
  | 'seq_overlap'
  | 'fork'
  | 'too_large'
  | 'quota_exceeded'
  | 'rate_limited'
  /** A compaction or key change past the day's count (`compact/begin`): it continues tomorrow. */
  | 'daily_limit'
  /** A local hub is reshaping its file (a rollover): try again shortly (retryable, 503). */
  | 'busy'
  | 'not_found'
  | 'cursor_ahead'
  | 'compaction_stale'
  /**
   * A key handoff that leaves out, or includes, a device it should not as the relay sees it
   * (a removal reached the relay after the rekeying till's last pull): run the rekey again.
   */
  | 'handoff_coverage'
  /**
   * The compaction ran out of time (the relay drops one an hour after its begin, and a rekey
   * holds other tills for at most 20 minutes): the line is too slow. Not retried.
   */
  | 'compaction_expired'
  /** Another till's compaction is under way: try again in a few minutes (retryable). */
  | 'compaction_busy'
  /** The pharmacy's sync key is being changed: old-key writes wait (retryable). */
  | 'rekey_in_progress'
  /** The batch or snapshot holds an op the relay recorded as erased: ingest the erasure first. */
  | 'erased_op'
  /** The pairing code was already claimed by another device (it works for one device only). */
  | 'pairing_used'
  /** This device is being removed: its requests wait while the vendor settles its bound (423). */
  | 'device_paused'
  /** `POST revision` with a revision older than the one the relay holds. */
  | 'stale_revision'
  /** `POST revision` with the relay's revision number but a different licence (409). */
  | 'revision_conflict'
  /** The removed device's stated last op is not the relay's head of it (409, with the head). */
  | 'removal_bound'
  | 'reset_expired'
  /** The owner removed this device in the app (423): it can no longer sync. */
  | 'device_removed'
  /** `POST removal` refused: the notice does not verify, breaks who-may-remove-whom, or the last device. */
  | 'removal_refused'
  | 'not_enabled'
  | 'server';

export interface SyncErrorBody {
  error: {
    code: SyncErrorCode;
    message: string;
    high?: number;
    /** With `seq_overlap`, `seq_gap`, `fork`: the hash of the device's op at `high`. */
    highHash?: string;
    head?: string;
    /** With `device_removed`: the signed notice that removed this key (verify before acting). */
    notice?: unknown;
  };
}

export interface PushResponse {
  cursor: string;
  duplicate: boolean;
  /** The server's highest seq for this device after the push. */
  high: number;
}

export interface PulledBatch {
  cursor: string;
  device: string;
  /** base64url of the envelope. */
  data: string;
}

export interface PullResponse {
  batches: PulledBatch[];
  /** Pass as `after` next time (it moves past batches the caller is not sent, such as its own). */
  next: string;
  more: boolean;
  /** The tenant's newest cursor. */
  head: string;
  /**
   * The owners' removal notices the relay holds (ADR-026), as signed: each till verifies them
   * against its own licence and refuses the removed keys' ops beyond their bounds.
   */
  removals?: unknown[];
  /**
   * The owner's signed ask to THIS device to send everything it holds, then retire (ADR-026).
   * The till verifies it (`verifyRemovalAsk`) before it does anything.
   */
  removing?: unknown;
  /** Pending requests by a newer device to remove an older one (24-hour wait, ADR-026). */
  removalRequests?: RemovalRequestInfo[];
  /** A wipe of the cloud copy that is waiting (24 hours from when it was asked for). */
  wipe?: PendingWipeInfo;
}

/** A wipe of the pharmacy's cloud copy that waits: any till may cancel it until `due`. */
export interface PendingWipeInfo {
  /** When it was asked for, and when it runs (ms since the epoch, the relay's clock). */
  at: number;
  due: number;
  /** The device that asked. */
  by: string;
  /** The sync key is forgotten too (every till is then paired again with a new key). */
  forgetKey: boolean;
}

/**
 * The binary pull page (R2-P4). Asked for with `Accept: PULL_BINARY_TYPE` and answered with that
 * content type; a relay that does not know it answers JSON, which the client still reads. The
 * body is `DWP1 | u32 length | JSON (the page without its batches: next, more, head, notices) |
 * for each batch: u16 length, cursor, u16 length, device, u32 length, envelope` (big-endian).
 * No base64 (a third more bytes, and the CPU on both ends), and no multi-megabyte JSON string.
 */
export const PULL_BINARY_TYPE = 'application/vnd.dawa.pull';
const PULL_MAGIC = new TextEncoder().encode('DWP1');

/** A pulled batch as raw envelope bytes. */
export interface RawPulledBatch {
  cursor: string;
  device: string;
  bytes: Uint8Array;
}

export function encodePullBody(
  page: Omit<PullResponse, 'batches'>,
  batches: readonly RawPulledBatch[],
): Uint8Array {
  const enc = new TextEncoder();
  const json = enc.encode(JSON.stringify(page));
  const parts = batches.map((b) => ({
    cursor: enc.encode(b.cursor),
    device: enc.encode(b.device),
    bytes: b.bytes,
  }));
  let size = 8 + json.length;
  for (const p of parts) size += 8 + p.cursor.length + p.device.length + p.bytes.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PULL_MAGIC, 0);
  view.setUint32(4, json.length);
  out.set(json, 8);
  let at = 8 + json.length;
  for (const p of parts) {
    if (p.cursor.length > 0xffff || p.device.length > 0xffff) throw new Error('Bad batch label');
    view.setUint16(at, p.cursor.length);
    out.set(p.cursor, at + 2);
    at += 2 + p.cursor.length;
    view.setUint16(at, p.device.length);
    out.set(p.device, at + 2);
    at += 2 + p.device.length;
    view.setUint32(at, p.bytes.length);
    out.set(p.bytes, at + 4);
    at += 4 + p.bytes.length;
  }
  return out;
}

/** Reads a binary pull page; null when it is not one, or is cut short or malformed. */
export function decodePullBody(
  bytes: Uint8Array,
): { page: Record<string, unknown>; batches: RawPulledBatch[] } | null {
  if (bytes.length < 8) return null;
  for (let i = 0; i < 4; i++) if (bytes[i] !== PULL_MAGIC[i]) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder('utf-8', { fatal: true });
  const jsonEnd = 8 + view.getUint32(4);
  if (jsonEnd > bytes.length) return null;
  let page: unknown;
  try {
    page = JSON.parse(dec.decode(bytes.subarray(8, jsonEnd)));
  } catch {
    return null;
  }
  if (typeof page !== 'object' || page === null || Array.isArray(page)) return null;
  const batches: RawPulledBatch[] = [];
  let at = jsonEnd;
  try {
    while (at < bytes.length) {
      const label = (): string | null => {
        if (at + 2 > bytes.length) return null;
        const end = at + 2 + view.getUint16(at);
        if (end > bytes.length) return null;
        const text = dec.decode(bytes.subarray(at + 2, end));
        at = end;
        return text;
      };
      const cursor = label();
      const device = cursor === null ? null : label();
      if (cursor === null || device === null || at + 4 > bytes.length) return null;
      const end = at + 4 + view.getUint32(at);
      if (end > bytes.length) return null;
      batches.push({ cursor, device, bytes: bytes.subarray(at + 4, end) });
      at = end;
    }
  } catch {
    return null;
  }
  return { page: page as Record<string, unknown>, batches };
}

export interface RemovalRequestInfo {
  /** The device to be removed, and its key. */
  deviceId: string;
  pubKey: string;
  /** The (newer) device that asked. */
  by: string;
  reason: 'lost' | 'broken' | 'replaced';
  /** When the relay took the request (ISO): the notice carries it as `waitFrom`. */
  waitFrom: string;
  /** When the removal may be made (ms): 24 hours, or a week while the target has not pulled. */
  until: number;
  /** The target pulled since the request (it could see the banner and cancel). */
  seen: boolean;
  /** When the request lapses unless finished (ms). */
  expires: number;
  /**
   * The requesting device's signed request (unverified here): the notice that finishes it, and an
   * ask, carry it (removal-notice hardening).
   */
  request?: unknown;
}

export interface HeadsResponse {
  head: string;
  /** The relay's epoch (see `CURSOR_RE`). */
  epoch: string;
  /** Highest seq held per device. */
  devices: Record<string, number>;
  /** `hash` of that op, per device. */
  hashes: Record<string, string>;
  usedBytes: number;
  quotaBytes: number;
  /**
   * The newest envelope version each device has said it reads (`heads?rv=`, R2-P2). A device
   * absent here has not said (an older app): writers keep to version 1 until every till on the
   * licence reads 2. A relay that does not keep this leaves it out.
   */
  readers?: Record<string, number>;
}

export class ResponseTooLargeError extends Error {}

export async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > max) throw new ResponseTooLargeError();
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      void reader.cancel().catch(() => undefined);
      throw new ResponseTooLargeError();
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
