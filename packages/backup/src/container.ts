import { bytesToHex, concatBytes, fromB64, fromUtf8, gunzip, gzip, toB64, utf8 } from './bytes.js';
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  dataKeyCheck,
  derivePassphraseKey,
  deriveFileKey,
  deriveRecoveryWrapKey,
  newDataKey,
  newKdfParams,
  randomNonce,
  randomSalt,
  validateKdf,
  type KdfParams,
} from './crypto.js';
import { BackupCorruptError, BackupFormatError, WrongKeyError } from './errors.js';
import { generateRecoveryKey, recoveryKeyId, recoveryKeyQrText } from './recovery-key.js';

/**
 * The `.dawabak` container (ADR-011 §1):
 *
 *   "DAWABAK1" | uint32 BE header length | header JSON (UTF-8, readable) | AES-256-GCM body
 *
 * The header says only what a restore needs: format version, file kind, key-derivation settings,
 * the two wrapped copies of the data key, and a derived watermark tag. No names, no data. It is
 * the AAD of the body, so changing a single header byte makes the body fail its check.
 */
const MAGIC = utf8('DAWABAK1');
const MAX_HEADER_BYTES = 16 * 1024;

export type BackupKind = 'snapshot' | 'segment';

export interface Wrap {
  /** base64 */
  nonce: string;
  /** base64 */
  ct: string;
}

export interface BackupHeader {
  v: 1;
  kind: BackupKind;
  createdAt: string;
  kdf: KdfParams;
  wraps: { passphrase: Wrap; recovery: Wrap };
  /** Public id of the recovery key (matches the printed sheet). */
  rkid: string;
  fileSalt: string;
  nonce: string;
  compression: 'gzip';
  /** Derived licence-ID watermark tag (PLAN §14.3 layer 4); the licence id itself stays inside. */
  watermark: string | null;
}

/**
 * Everything a device keeps to make backups without asking for the passphrase again: the data
 * key and the two wraps. It lives on this PC only (like the licence device key), never in the
 * ledger, never in a backup, never uploaded (ADR-011 §2).
 */
export interface BackupKeyset {
  dataKeyHex: string;
  kdf: KdfParams;
  wraps: { passphrase: Wrap; recovery: Wrap };
  rkid: string;
  createdAt: string;
}

export const MIN_PASSPHRASE_LENGTH = 10;

export function passphraseProblem(passphrase: string): string | null {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    return `Use at least ${String(MIN_PASSPHRASE_LENGTH)} characters: a few ordinary words is best`;
  }
  return null;
}

const wrapAad = (by: 'passphrase' | 'recovery'): Uint8Array => utf8(`dawa-bak-wrap-v1:${by}`);

async function wrapKey(kek: Uint8Array, by: 'passphrase' | 'recovery', dataKey: Uint8Array) {
  const nonce = randomNonce();
  const ct = await aesGcmEncrypt(kek, nonce, dataKey, wrapAad(by));
  return { nonce: toB64(nonce), ct: toB64(ct) } satisfies Wrap;
}

/**
 * Backup set-up: a new data key, wrapped under the passphrase and under a freshly made recovery
 * key. The recovery key is returned ONCE (words and QR text) for the owner to print; only its id
 * is kept.
 */
export async function createBackupKeys(
  passphrase: string,
  options: { cost?: { m: number; t: number; p: number }; nowMs?: number } = {},
): Promise<{ keyset: BackupKeyset; recoveryWords: string[]; recoveryQrText: string }> {
  const problem = passphraseProblem(passphrase);
  if (problem) throw new Error(problem);
  const kdf = newKdfParams(options.cost);
  const dataKey = newDataKey();
  const recovery = generateRecoveryKey();
  const pKek = await derivePassphraseKey(passphrase, kdf);
  const rKek = deriveRecoveryWrapKey(recovery.bytes, kdf);
  const keyset: BackupKeyset = {
    dataKeyHex: bytesToHex(dataKey),
    kdf,
    wraps: {
      passphrase: await wrapKey(pKek, 'passphrase', dataKey),
      recovery: await wrapKey(rKek, 'recovery', dataKey),
    },
    rkid: recoveryKeyId(recovery.bytes),
    createdAt: new Date(options.nowMs ?? Date.now()).toISOString(),
  };
  return {
    keyset,
    recoveryWords: recovery.words,
    recoveryQrText: recoveryKeyQrText(recovery.words),
  };
}

export function dataKeyOf(keyset: BackupKeyset): Uint8Array {
  const hex = keyset.dataKeyHex;
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new BackupFormatError('The stored backup key is damaged');
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function keysetKeyCheck(keyset: BackupKeyset): string {
  return dataKeyCheck(dataKeyOf(keyset));
}

export interface SealInput {
  kind: BackupKind;
  keyset: BackupKeyset;
  /** The payload before compression. */
  plaintext: Uint8Array;
  nowMs?: number;
  watermark?: string | null;
}

export async function sealBackup(input: SealInput): Promise<Uint8Array> {
  const dataKey = dataKeyOf(input.keyset);
  const fileSalt = randomSalt();
  const nonce = randomNonce();
  const header: BackupHeader = {
    v: 1,
    kind: input.kind,
    createdAt: new Date(input.nowMs ?? Date.now()).toISOString(),
    kdf: input.keyset.kdf,
    wraps: input.keyset.wraps,
    rkid: input.keyset.rkid,
    fileSalt: toB64(fileSalt),
    nonce: toB64(nonce),
    compression: 'gzip',
    watermark: input.watermark ?? null,
  };
  const headerBytes = utf8(JSON.stringify(header));
  const prefix = concatBytes(MAGIC, u32(headerBytes.length), headerBytes);
  const body = await aesGcmEncrypt(
    deriveFileKey(dataKey, fileSalt),
    nonce,
    await gzip(input.plaintext),
    prefix,
  );
  return concatBytes(prefix, body);
}

function u32(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}

export interface ParsedContainer {
  header: BackupHeader;
  /** magic + length + header: the AAD of the body. */
  prefix: Uint8Array;
  body: Uint8Array;
}

/** Reads the header only. Cheap; no key needed. Throws `BackupFormatError` for anything else. */
export function parseContainer(bytes: Uint8Array): ParsedContainer {
  if (bytes.length < MAGIC.length + 4 + 2) {
    throw new BackupFormatError('This is not a Dawa backup file (too short)');
  }
  for (let i = 0; i < MAGIC.length; i += 1) {
    if (bytes[i] !== MAGIC[i]) throw new BackupFormatError('This is not a Dawa backup file');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = view.getUint32(MAGIC.length);
  if (headerLen > MAX_HEADER_BYTES || MAGIC.length + 4 + headerLen > bytes.length) {
    throw new BackupFormatError('This backup file is damaged (its header is cut short)');
  }
  let header: BackupHeader;
  try {
    header = JSON.parse(
      fromUtf8(bytes.subarray(MAGIC.length + 4, MAGIC.length + 4 + headerLen)),
    ) as BackupHeader;
  } catch {
    throw new BackupFormatError('This backup file is damaged (unreadable header)');
  }
  if (header.v !== 1) {
    throw new BackupFormatError(
      'This backup was made by a newer version of the app. Update the app, then try again',
    );
  }
  if (header.kind !== 'snapshot' && header.kind !== 'segment') {
    throw new BackupFormatError('This backup file is damaged (unknown kind)');
  }
  if (header.compression !== 'gzip') throw new BackupFormatError('Unknown compression');
  validateKdf(header.kdf);
  const prefixLen = MAGIC.length + 4 + headerLen;
  return {
    header,
    prefix: bytes.subarray(0, prefixLen),
    body: bytes.subarray(prefixLen),
  };
}

export type BackupCredential =
  | { passphrase: string }
  | { recoveryKey: Uint8Array }
  | { dataKey: Uint8Array };

/** Unwraps the data key with whatever the person has. Throws `WrongKeyError` if it does not open. */
export async function unwrapDataKey(
  header: BackupHeader,
  credential: BackupCredential,
): Promise<Uint8Array> {
  if ('dataKey' in credential) return credential.dataKey;
  const by = 'passphrase' in credential ? 'passphrase' : 'recovery';
  const kek =
    'passphrase' in credential
      ? await derivePassphraseKey(credential.passphrase, header.kdf)
      : deriveRecoveryWrapKey(credential.recoveryKey, header.kdf);
  const wrap = header.wraps[by];
  try {
    return await aesGcmDecrypt(kek, fromB64(wrap.nonce), fromB64(wrap.ct), wrapAad(by));
  } catch (err) {
    if (err instanceof BackupCorruptError) throw new WrongKeyError(by);
    throw err;
  }
}

/** The non-secret part of a keyset: what a backup header (and the `ledger.restored` op) carries. */
export interface BackupKeyring {
  kdf: KdfParams;
  wraps: { passphrase: Wrap; recovery: Wrap };
  rkid: string;
}

export function keyringOf(source: BackupKeyset | BackupHeader): BackupKeyring {
  return { kdf: source.kdf, wraps: source.wraps, rkid: source.rkid };
}

/**
 * Proves the person holds the passphrase or recovery key, from the key wraps alone (no backup
 * file, no local state), and rebuilds this PC's keyset from them. Used after a restore, before the
 * owner may set new credentials (ADR-011 §5). Throws `WrongKeyError`.
 */
export async function unlockKeyring(
  keyring: BackupKeyring,
  credential: { passphrase: string } | { recoveryKey: Uint8Array },
  nowMs: number = Date.now(),
): Promise<{ keyCheck: string; keyset: BackupKeyset }> {
  validateKdf(keyring.kdf);
  const dataKey = await unwrapDataKey(keyring as unknown as BackupHeader, credential);
  return {
    keyCheck: dataKeyCheck(dataKey),
    keyset: {
      dataKeyHex: bytesToHex(dataKey),
      kdf: keyring.kdf,
      wraps: keyring.wraps,
      rkid: keyring.rkid,
      createdAt: new Date(nowMs).toISOString(),
    },
  };
}

export interface OpenedBackup {
  header: BackupHeader;
  plaintext: Uint8Array;
  dataKey: Uint8Array;
}

/**
 * Decrypts a backup. Wrong passphrase or recovery key: `WrongKeyError`. Right key but the body
 * was edited, truncated or damaged: `BackupCorruptError`. Nothing is returned unless the whole
 * file authenticated.
 */
export async function openBackup(
  bytes: Uint8Array,
  credential: BackupCredential,
): Promise<OpenedBackup> {
  const { header, prefix, body } = parseContainer(bytes);
  const dataKey = await unwrapDataKey(header, credential);
  const packed = await aesGcmDecrypt(
    deriveFileKey(dataKey, fromB64(header.fileSalt)),
    fromB64(header.nonce),
    body,
    prefix,
  );
  let plaintext: Uint8Array;
  try {
    plaintext = await gunzip(packed);
  } catch {
    throw new BackupCorruptError();
  }
  return { header, plaintext, dataKey };
}

/**
 * Rebuilds a keyset from an opened backup, so a PC restored from a backup keeps making backups
 * under the same passphrase and recovery key without asking for them again.
 */
export function keysetFromOpened(opened: OpenedBackup, nowMs: number = Date.now()): BackupKeyset {
  return {
    dataKeyHex: bytesToHex(opened.dataKey),
    kdf: opened.header.kdf,
    wraps: opened.header.wraps,
    rkid: opened.header.rkid,
    createdAt: new Date(nowMs).toISOString(),
  };
}
