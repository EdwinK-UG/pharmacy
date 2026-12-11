import { verifyDeviceProof, type LicenceDevice } from '@dawa/licensing';
import type { ChainedSyncOp } from '../index.js';
import {
  COMPRESSION_DEFLATE_RAW,
  ENVELOPE_COMPRESSED,
  SYNC_BATCH_SIG_PURPOSE,
  SYNC_BLOB_SIG_PURPOSE,
  sha256Hex,
  SYNC_LIMITS,
  batchSignatureBinding,
  encodeEnvelope,
  encodeScrubbed,
  fromB64u,
  parseEnvelope,
  toB64u,
  type BatchHeader,
  type BlobHeader,
  type EnvelopeHeader,
} from './protocol.js';

/**
 * End-to-end encryption for cloud sync (ADR-026). The tenant SYNC KEY (32 random bytes) is made
 * on the first device and handed to the others by pairing; the server never sees it. Everything
 * leaves a device sealed with AES-256-GCM under a key derived from it, with a fresh random 96-bit
 * nonce, and the cleartext header as additional data.
 */

export type SyncCryptoErrorCode =
  | 'malformed'
  | 'wrong_key'
  | 'corrupt'
  | 'wrong_tenant'
  | 'bad_batch'
  | 'removed_history_unverifiable'
  | 'removed_history_incomplete'
  | 'removed_history_limit'
  | 'pull_page_limit'
  | 'bad_signature'
  | 'unknown_device'
  /** An op of a device the licence removed, beyond the last op its signed bound allows. */
  | 'beyond_removal';

export class SyncCryptoError extends Error {
  constructor(
    readonly code: SyncCryptoErrorCode,
    message: string,
    /** With `beyond_removal`: the device whose op went past its bound. */
    readonly deviceId?: string,
  ) {
    super(message);
    this.name = 'SyncCryptoError';
  }
}

/**
 * An op batch whose plaintext is over `SYNC_LIMITS.maxBatchPlainBytes`: never sealed (a reader
 * would refuse it). Split the run instead (`sealFitting`).
 */
export class BatchTooLargeError extends Error {
  constructor(readonly plainBytes: number) {
    super(
      `A batch of ${String(plainBytes)} bytes is over the ${String(SYNC_LIMITS.maxBatchPlainBytes)}-byte limit`,
    );
    this.name = 'BatchTooLargeError';
  }
}

export const SYNC_KEY_BYTES = 32;

export function newSyncKey(): Uint8Array {
  const k = new Uint8Array(SYNC_KEY_BYTES);
  crypto.getRandomValues(k);
  return k;
}

type AesKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export interface SyncKeys {
  tenant: string;
  kid: string;
  enc: AesKey;
}

const SALT = new TextEncoder().encode('dawa-sync-v1');

async function hkdf(ikm: AesKey, info: string, bits: number): Promise<Uint8Array> {
  const out = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: SALT, info: new TextEncoder().encode(info) },
    ikm,
    bits,
  );
  return new Uint8Array(out);
}

/** Derives the encryption key and its id for one tenant. The raw key is not kept. */
export async function deriveSyncKeys(syncKey: Uint8Array, tenant: string): Promise<SyncKeys> {
  if (syncKey.length !== SYNC_KEY_BYTES) throw new Error('A sync key is 32 bytes');
  const ikm = await crypto.subtle.importKey('raw', syncKey, 'HKDF', false, ['deriveBits']);
  const encBytes = await hkdf(ikm, `enc|${tenant}`, 256);
  const kidBytes = await hkdf(ikm, `kid|${tenant}`, 64);
  const enc = await crypto.subtle.importKey('raw', encBytes, 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
  encBytes.fill(0);
  let kid = '';
  for (const b of kidBytes) kid += b.toString(16).padStart(2, '0');
  return { tenant, kid, enc };
}

type HeaderInput =
  | Omit<BatchHeader, 'v' | 't' | 'kid' | 'iv' | 'dir' | 'z'>
  | Omit<BlobHeader, 'v' | 't' | 'kid' | 'iv' | 'dir'>;

/** How an op batch is sealed: `compress` writes a version-2 envelope (R2-P2). */
export interface SealOptions {
  compress?: boolean;
}

async function streamThrough(
  data: Uint8Array,
  transform: TransformStream<Uint8Array, Uint8Array>,
  max = Infinity,
): Promise<Uint8Array | null> {
  const reader = new Blob([data as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(transform)
    .getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel();
      return null;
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

/** Raw DEFLATE (`z: 1`), with what every runtime has (browsers, the webview, Node, Workers). */
export async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  return (await streamThrough(data, new CompressionStream('deflate-raw'))) as Uint8Array;
}

/** Inflates raw DEFLATE; null past `max` bytes (a batch never inflates that far). */
export async function inflateRaw(data: Uint8Array, max: number): Promise<Uint8Array | null> {
  return streamThrough(data, new DecompressionStream('deflate-raw'), max);
}

/** Seals `plaintext` into an envelope. The header (with the nonce) is the additional data. */
export async function seal(
  keys: SyncKeys,
  header: HeaderInput,
  plaintext: Uint8Array,
  options: SealOptions = {},
): Promise<Uint8Array> {
  // The limit a reader inflates to, enforced here for every op batch (R2-P2).
  if (header.kind === 'ops' && plaintext.length > SYNC_LIMITS.maxBatchPlainBytes) {
    throw new BatchTooLargeError(plaintext.length);
  }
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  // Only op batches are compressed: blobs keep version 1.
  const compress = options.compress === true && header.kind === 'ops';
  const full: EnvelopeHeader =
    header.kind === 'ops'
      ? {
          v: compress ? ENVELOPE_COMPRESSED : 1,
          kind: 'ops',
          t: keys.tenant,
          d: header.d,
          f: header.f,
          to: header.to,
          n: header.n,
          p: header.p,
          h: header.h,
          ...(header.sc !== undefined ? { sc: header.sc } : {}),
          ...(compress ? { z: COMPRESSION_DEFLATE_RAW } : {}),
          dir: 'up',
          kid: keys.kid,
          iv: toB64u(iv),
        }
      : {
          v: 1,
          kind: 'blob',
          t: keys.tenant,
          d: header.d,
          key: header.key,
          ver: header.ver,
          dir: 'up',
          kid: keys.kid,
          iv: toB64u(iv),
        };
  const headerBytes = new TextEncoder().encode(JSON.stringify(full));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: headerBytes, tagLength: 128 },
      keys.enc,
      compress ? await deflateRaw(plaintext) : plaintext,
    ),
  );
  return encodeEnvelope(headerBytes, ct);
}

/** Opens an envelope sealed for this tenant. Throws `SyncCryptoError`. */
export async function open(
  keys: SyncKeys,
  bytes: Uint8Array,
): Promise<{ header: EnvelopeHeader; plaintext: Uint8Array }> {
  const env = parseEnvelope(bytes);
  if (!env) throw new SyncCryptoError('malformed', 'The synced data is damaged');
  if (env.header.t !== keys.tenant) {
    throw new SyncCryptoError('wrong_tenant', 'The synced data belongs to another pharmacy');
  }
  if (env.header.kid !== keys.kid) {
    throw new SyncCryptoError(
      'wrong_key',
      'The synced data was sealed with a different sync key. Pair this device again.',
    );
  }
  let pt: Uint8Array;
  try {
    pt = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: fromB64u(env.header.iv),
          additionalData: env.headerBytes,
          tagLength: 128,
        },
        keys.enc,
        env.ciphertext,
      ),
    );
  } catch {
    throw new SyncCryptoError('corrupt', 'The synced data was changed or damaged');
  }
  if (env.header.kind === 'ops' && env.header.v === ENVELOPE_COMPRESSED) {
    // Sealed by a device with the sync key, so authentic; still bounded, and by the same limit a
    // writer seals to: never inflated past it.
    const inflated = await inflateRaw(pt, SYNC_LIMITS.maxBatchPlainBytes).catch(() => null);
    if (!inflated) throw new SyncCryptoError('bad_batch', 'The batch is not readable');
    pt = inflated;
  }
  return { header: env.header, plaintext: pt };
}

/** Signs a request or a batch for this device: a `createDeviceProof` string. */
export type DeviceProofSigner = (purpose: string, bindHex: string) => Promise<string>;

/** What is inside a sealed op batch. */
/**
 * The producing device's signature over one range of its chain: what a batch carries, and what a
 * base segment (after a compaction) carries for each original batch it packs.
 */
export interface Attestation {
  f: number;
  to: number;
  /** prevHash of op `f`, hash of op `to`. */
  p: string;
  h: string;
  /** Device proof (purpose `dawa-sync-batch-v1`) over `batchSignatureBinding`. */
  sig: string;
}

export interface BatchPlaintext {
  v: 1;
  ops: ChainedSyncOp[];
  /** A batch: one signature over its whole range. */
  sig?: string;
  /**
   * A base segment (a compaction re-sealed a device's original batches, perhaps with erased
   * payloads scrubbed): the original signatures, one per original batch, covering the segment.
   */
  atts?: Attestation[];
}

/**
 * One device, contiguous seq, linked by prevHash, one tenantId throughout. The ops' tenantId is
 * the ledger's own id (the app has always written 'ten-local', and it is hashed into the chain),
 * not the licence id: the pharmacy is bound by the header `t` (AAD), the key derivation and the
 * server's licence check; the engine compares ops' tenantId with its own ledger.
 */
function checkLinkage(
  ops: readonly ChainedSyncOp[],
  deviceId: string,
): { fromSeq: number; toSeq: number; firstPrevHash: string; lastHash: string } {
  const first = ops[0];
  const last = ops[ops.length - 1];
  if (!first || !last) throw new SyncCryptoError('bad_batch', 'An empty batch');
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i] as ChainedSyncOp;
    if (op.tenantId !== first.tenantId) {
      throw new SyncCryptoError('bad_batch', 'A batch mixes tenants');
    }
    if (op.deviceId !== deviceId) {
      throw new SyncCryptoError('bad_batch', 'A batch mixes devices');
    }
    if (op.seq !== first.seq + i) throw new SyncCryptoError('bad_batch', 'A batch skips a seq');
    if (i > 0 && op.prevHash !== (ops[i - 1] as ChainedSyncOp).hash) {
      throw new SyncCryptoError('bad_batch', 'A batch breaks the hash chain');
    }
  }
  return {
    fromSeq: first.seq,
    toSeq: last.seq,
    firstPrevHash: first.prevHash,
    lastHash: last.hash,
  };
}

/** Says whether the ledger holds this op scrubbed (an erased patient's, ADR-024). */
export type ScrubbedCheck = (op: ChainedSyncOp) => boolean;

/** Offsets (from the first op) of the scrubbed ops. */
export function scrubbedOffsets(
  ops: readonly ChainedSyncOp[],
  isScrubbed: ScrubbedCheck | undefined,
): number[] {
  if (!isScrubbed) return [];
  const out: number[] = [];
  ops.forEach((op, i) => {
    if (isScrubbed(op)) out.push(i);
  });
  return out;
}

/**
 * Seals a run of ops in as few batches as fit `SYNC_LIMITS.maxBatchPlainBytes`: a run that does
 * not fit is split in two, and so on (R2-P2). One op that does not fit throws `BatchTooLargeError`.
 * In order; nothing is sent here.
 */
export async function sealFitting(
  ops: readonly ChainedSyncOp[],
  sealRun: (run: readonly ChainedSyncOp[]) => Promise<Uint8Array>,
): Promise<Array<{ ops: ChainedSyncOp[]; sealed: Uint8Array }>> {
  try {
    return [{ ops: [...ops], sealed: await sealRun(ops) }];
  } catch (e) {
    if (!(e instanceof BatchTooLargeError) || ops.length < 2) throw e;
    const half = Math.ceil(ops.length / 2);
    return [
      ...(await sealFitting(ops.slice(0, half), sealRun)),
      ...(await sealFitting(ops.slice(half), sealRun)),
    ];
  }
}

/** Builds and seals one batch of this device's ops (seq-contiguous, hash-linked). */
export async function sealBatch(
  keys: SyncKeys,
  deviceId: string,
  ops: readonly ChainedSyncOp[],
  sign: DeviceProofSigner,
  isScrubbed?: ScrubbedCheck,
  options: SealOptions = {},
): Promise<Uint8Array> {
  if (ops.length > SYNC_LIMITS.maxOpsPerBatch) throw new Error('Too many ops for one batch');
  const link = checkLinkage(ops, deviceId);
  const sc = scrubbedOffsets(ops, isScrubbed);
  const sig = await sign(
    SYNC_BATCH_SIG_PURPOSE,
    await batchSignatureBinding({ tenant: keys.tenant, deviceId, ...link }),
  );
  const body: BatchPlaintext = { v: 1, ops: [...ops], sig };
  return seal(
    keys,
    {
      kind: 'ops',
      d: deviceId,
      f: link.fromSeq,
      to: link.toSeq,
      n: ops.length,
      p: link.firstPrevHash,
      h: link.lastHash,
      ...(sc.length > 0 ? { sc: encodeScrubbed(sc, ops.length) as string } : {}),
    },
    new TextEncoder().encode(JSON.stringify(body)),
    options,
  );
}

/** Looks up a device's Ed25519 public key (current licence, plus earlier revisions the app kept). */
export type DeviceKeyLookup = (deviceId: string) => string | undefined;

export function deviceKeysFrom(
  ...lists: readonly (readonly Pick<LicenceDevice, 'deviceId' | 'pubKey'>[])[]
): DeviceKeyLookup {
  const m = new Map<string, string>();
  for (const list of lists) for (const d of list) m.set(d.deviceId, d.pubKey);
  return (id) => m.get(id);
}

/**
 * Opens and checks an op batch: the envelope decrypts under this tenant's key, the header and the
 * ops agree (tenant, device, seq range), the ops link into one chain, and the producing device
 * signed exactly this range and chain ends. Recomputing each op hash is left to the ledger's
 * ingest, which does it anyway.
 */
export async function openBatch(
  keys: SyncKeys,
  bytes: Uint8Array,
  deviceKey: DeviceKeyLookup,
): Promise<{
  header: BatchHeader;
  ops: ChainedSyncOp[];
  atts: Attestation[];
  /**
   * The batch's plaintext size without its signature or attestations: an upper bound for its ops'
   * JSON (sizing a compaction, which counts the attestations it carries on separately; review
   * #159).
   */
  opsBytes: number;
}> {
  const { header, plaintext } = await open(keys, bytes);
  if (header.kind !== 'ops') throw new SyncCryptoError('bad_batch', 'Not an op batch');
  let body: BatchPlaintext;
  try {
    body = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(plaintext),
    ) as BatchPlaintext;
  } catch {
    throw new SyncCryptoError('bad_batch', 'The batch is not readable');
  }
  const hasSig = typeof body.sig === 'string';
  const hasAtts = Array.isArray(body.atts) && body.atts.length > 0;
  if (body.v !== 1 || !Array.isArray(body.ops) || hasSig === hasAtts) {
    throw new SyncCryptoError('bad_batch', 'The batch is not readable');
  }
  const link = checkLinkage(body.ops, header.d);
  if (
    link.fromSeq !== header.f ||
    link.toSeq !== header.to ||
    body.ops.length !== header.n ||
    link.firstPrevHash !== header.p ||
    link.lastHash !== header.h
  ) {
    throw new SyncCryptoError('bad_batch', 'The batch does not match its header');
  }
  const pubKey = deviceKey(header.d);
  if (!pubKey) {
    throw new SyncCryptoError(
      'unknown_device',
      'A batch comes from a device this licence does not list. Load the current licence.',
    );
  }
  const atts: Attestation[] = hasSig
    ? [
        {
          f: link.fromSeq,
          to: link.toSeq,
          p: link.firstPrevHash,
          h: link.lastHash,
          sig: body.sig as string,
        },
      ]
    : (body.atts as Attestation[]);
  // The attestations must cover the ops exactly, end to end, each at real chain ends.
  let next = link.fromSeq;
  for (const a of atts) {
    // Checked before any field is read: a null entry is a bad batch, not a TypeError.
    if (a === null || typeof a !== 'object') {
      throw new SyncCryptoError('bad_batch', 'The batch signatures do not cover it');
    }
    const first = body.ops[a.f - link.fromSeq];
    const last = body.ops[a.to - link.fromSeq];
    if (
      a.f !== next ||
      a.to < a.f ||
      !first ||
      !last ||
      first.prevHash !== a.p ||
      last.hash !== a.h ||
      typeof a.sig !== 'string'
    ) {
      throw new SyncCryptoError('bad_batch', 'The batch signatures do not cover it');
    }
    const bind = await batchSignatureBinding({
      tenant: keys.tenant,
      deviceId: header.d,
      fromSeq: a.f,
      toSeq: a.to,
      firstPrevHash: a.p,
      lastHash: a.h,
    });
    if (!signedBy(keys, header.d, pubKey, SYNC_BATCH_SIG_PURPOSE, a.sig, bind)) {
      throw new SyncCryptoError('bad_signature', 'A batch signature does not verify');
    }
    next = a.to + 1;
  }
  if (next !== link.toSeq + 1) {
    throw new SyncCryptoError('bad_batch', 'The batch signatures do not cover it');
  }
  // The signature or attestations are ASCII (base64, hex, numbers): their JSON length is bytes.
  const signedPart = JSON.stringify(hasSig ? body.sig : body.atts).length;
  return { header, ops: body.ops, atts, opsBytes: plaintext.length - signedPart };
}

/**
 * Seals a base segment: ops of one device (as stored in the ledger now, so with erased payloads
 * scrubbed), with the original device signatures that cover them. Ids, seqs and hashes are as
 * the device chained them; only a scrubbed payload differs, which the ledger's ingest vouches for
 * through the chained erase op (ADR-024).
 */
export async function sealSegment(
  keys: SyncKeys,
  deviceId: string,
  ops: readonly ChainedSyncOp[],
  atts: readonly Attestation[],
  isScrubbed?: ScrubbedCheck,
  options: SealOptions = {},
): Promise<Uint8Array> {
  if (ops.length > SYNC_LIMITS.maxOpsPerBatch) throw new Error('Too many ops for one segment');
  const link = checkLinkage(ops, deviceId);
  const sc = scrubbedOffsets(ops, isScrubbed);
  const body: BatchPlaintext = { v: 1, ops: [...ops], atts: [...atts] };
  return seal(
    keys,
    {
      kind: 'ops',
      d: deviceId,
      f: link.fromSeq,
      to: link.toSeq,
      n: ops.length,
      p: link.firstPrevHash,
      h: link.lastHash,
      ...(sc.length > 0 ? { sc: encodeScrubbed(sc, ops.length) as string } : {}),
    },
    new TextEncoder().encode(JSON.stringify(body)),
    options,
  );
}

/** A device proof checked at the time it states: batches and blobs are read long after. */
function signedBy(
  keys: SyncKeys,
  deviceId: string,
  pubKey: string,
  purpose: string,
  sig: string,
  bind: string,
): boolean {
  const ts = Number(sig.split('.').slice(-4)[0]);
  const proof = verifyDeviceProof(
    sig,
    {
      licenceId: keys.tenant,
      devices: [{ deviceId, pubKey, fingerprintHash: '0'.repeat(64), activatedAt: '' }],
    },
    purpose,
    Number.isSafeInteger(ts) ? ts : 0,
    bind,
  );
  return proof.ok && proof.deviceId === deviceId;
}

async function blobBinding(
  tenant: string,
  deviceId: string,
  key: string,
  version: number,
  data: Uint8Array,
): Promise<string> {
  return sha256Hex(
    ['dawa-sync-blob-v1', tenant, deviceId, key, String(version), await sha256Hex(data)].join('\n'),
  );
}

/**
 * Seals a blob (a snapshot for a new till). Its plaintext carries the writing device's signature
 * over the tenant, device, name, version and content, so a reader knows who wrote it and which
 * version it is (AES-GCM alone proves only "someone with the sync key").
 */
export async function sealBlob(
  keys: SyncKeys,
  deviceId: string,
  key: string,
  data: Uint8Array,
  version: number,
  sign: DeviceProofSigner,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(version) || version < 0) throw new Error('Bad blob version');
  const sig = new TextEncoder().encode(
    await sign(SYNC_BLOB_SIG_PURPOSE, await blobBinding(keys.tenant, deviceId, key, version, data)),
  );
  const plain = new Uint8Array(4 + sig.length + data.length);
  new DataView(plain.buffer).setUint32(0, sig.length);
  plain.set(sig, 4);
  plain.set(data, 4 + sig.length);
  return seal(keys, { kind: 'blob', d: deviceId, key, ver: version }, plain);
}

export interface OpenedBlob {
  data: Uint8Array;
  /** The device that wrote it (its signature verified). */
  deviceId: string;
  /** The writer's version: compare with what you expect, the server could serve an older one. */
  version: number;
}

export async function openBlob(
  keys: SyncKeys,
  key: string,
  bytes: Uint8Array,
  deviceKey: DeviceKeyLookup,
): Promise<OpenedBlob> {
  const { header, plaintext } = await open(keys, bytes);
  if (header.kind !== 'blob' || header.key !== key) {
    throw new SyncCryptoError('bad_batch', 'The stored file is not the one asked for');
  }
  if (plaintext.length < 4) throw new SyncCryptoError('bad_batch', 'The stored file is damaged');
  const sigLen = new DataView(plaintext.buffer, plaintext.byteOffset).getUint32(0);
  if (sigLen > 1024 || 4 + sigLen > plaintext.length) {
    throw new SyncCryptoError('bad_batch', 'The stored file is damaged');
  }
  const sig = new TextDecoder().decode(plaintext.subarray(4, 4 + sigLen));
  const data = plaintext.slice(4 + sigLen);
  const pubKey = deviceKey(header.d);
  if (!pubKey) {
    throw new SyncCryptoError(
      'unknown_device',
      'The file comes from a device this licence does not list.',
    );
  }
  const bind = await blobBinding(keys.tenant, header.d, key, header.ver, data);
  if (!signedBy(keys, header.d, pubKey, SYNC_BLOB_SIG_PURPOSE, sig, bind)) {
    throw new SyncCryptoError('bad_signature', 'The file signature does not verify');
  }
  return { data, deviceId: header.d, version: header.ver };
}
