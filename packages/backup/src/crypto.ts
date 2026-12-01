import { argon2idAsync } from '@noble/hashes/argon2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { bytesToHex, concatBytes, fromB64, toB64, utf8 } from './bytes.js';
import { BackupCorruptError, BackupFormatError } from './errors.js';

/**
 * Key handling for backups (PLAN §3.4 "Encryption", ADR-011 §2):
 *
 *  - one random 256-bit DATA KEY per pharmacy, never derived, never uploaded in the clear;
 *  - it is stored WRAPPED twice in every backup header: once under a key derived from the
 *    passphrase with Argon2id, once under a key derived from the recovery key. Either opens it;
 *  - every file is encrypted under its own key (HKDF of the data key and a fresh salt), with
 *    AES-256-GCM, and the whole header is authenticated, so nothing can be swapped or edited.
 */

export interface KdfParams {
  alg: 'argon2id';
  /** Memory in KiB. */
  m: number;
  /** Passes. */
  t: number;
  /** Lanes. */
  p: number;
  /** base64, 16 to 64 bytes. */
  salt: string;
}

/** 64 MiB, 3 passes: about three seconds in Node's pure-JS implementation; re-measure in the browser on the pilot PC. Paid once at set-up and once per restore. */
export const DEFAULT_KDF_COST = { m: 65_536, t: 3, p: 1 } as const;

/**
 * A backup file is untrusted input. Its cost parameters are bounded so a crafted header cannot
 * make a PC allocate gigabytes or run for hours before the first check fails.
 */
export const KDF_LIMITS = { minM: 8, maxM: 262_144, minT: 1, maxT: 10, minP: 1, maxP: 4 } as const;

export function validateKdf(kdf: KdfParams): void {
  const ok =
    kdf.alg === 'argon2id' &&
    Number.isInteger(kdf.m) &&
    Number.isInteger(kdf.t) &&
    Number.isInteger(kdf.p) &&
    kdf.m >= Math.max(KDF_LIMITS.minM, 8 * kdf.p) &&
    kdf.m <= KDF_LIMITS.maxM &&
    kdf.t >= KDF_LIMITS.minT &&
    kdf.t <= KDF_LIMITS.maxT &&
    kdf.p >= KDF_LIMITS.minP &&
    kdf.p <= KDF_LIMITS.maxP &&
    typeof kdf.salt === 'string';
  if (!ok) throw new BackupFormatError('This backup uses key settings this app does not accept');
  let saltLen = 0;
  try {
    saltLen = fromB64(kdf.salt).length;
  } catch {
    saltLen = 0;
  }
  if (saltLen < 16 || saltLen > 64) throw new BackupFormatError('This backup header is damaged');
}

export function newKdfParams(
  cost: { m: number; t: number; p: number } = DEFAULT_KDF_COST,
): KdfParams {
  const kdf: KdfParams = { alg: 'argon2id', ...cost, salt: toB64(randomBytes(16)) };
  validateKdf(kdf);
  return kdf;
}

/** Passphrase to a 256-bit wrapping key. NFKC so the same words type the same on any keyboard. */
export async function derivePassphraseKey(passphrase: string, kdf: KdfParams): Promise<Uint8Array> {
  validateKdf(kdf);
  return argon2idAsync(utf8(passphrase.normalize('NFKC')), fromB64(kdf.salt), {
    t: kdf.t,
    m: kdf.m,
    p: kdf.p,
    dkLen: 32,
    asyncTick: 10,
  });
}

/** The recovery key already holds 256 random bits, so a fast KDF is enough. */
export function deriveRecoveryWrapKey(recoveryKey: Uint8Array, kdf: KdfParams): Uint8Array {
  return hkdf(sha256, recoveryKey, fromB64(kdf.salt), utf8('dawa-bak-recovery-wrap-v1'), 32);
}

/** The key one file is encrypted under. A fresh salt per file keeps nonces and keys independent. */
export function deriveFileKey(dataKey: Uint8Array, fileSalt: Uint8Array): Uint8Array {
  return hkdf(sha256, dataKey, fileSalt, utf8('dawa-bak-file-v1'), 32);
}

/** Proves possession of the data key without revealing it (stored in the `ledger.restored` op). */
export function dataKeyCheck(dataKey: Uint8Array): string {
  return bytesToHex(sha256(concatBytes(utf8('dawa-bak-keycheck-v1'), dataKey)));
}

export function newDataKey(): Uint8Array {
  return randomBytes(32);
}

type SubtleLike = {
  importKey: (...a: unknown[]) => Promise<unknown>;
  encrypt: (...a: unknown[]) => Promise<ArrayBuffer>;
  decrypt: (...a: unknown[]) => Promise<ArrayBuffer>;
};

function subtle(): SubtleLike {
  const s = (globalThis.crypto as unknown as { subtle?: SubtleLike } | undefined)?.subtle;
  if (!s) throw new Error('This browser has no WebCrypto (an https or localhost page is needed)');
  return s;
}

async function aesKey(raw: Uint8Array): Promise<unknown> {
  return subtle().importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function aesGcmEncrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  const out = await subtle().encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
    await aesKey(key),
    plaintext,
  );
  return new Uint8Array(out);
}

/** Throws `BackupCorruptError` when the tag does not verify (wrong key, edited or cut short). */
export async function aesGcmDecrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  try {
    const out = await subtle().decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
      await aesKey(key),
      ciphertext,
    );
    return new Uint8Array(out);
  } catch {
    throw new BackupCorruptError();
  }
}

export function randomNonce(): Uint8Array {
  return randomBytes(12);
}

export function randomSalt(): Uint8Array {
  return randomBytes(16);
}
