/**
 * People sign their own changes to who may do what (ADR-035).
 *
 * The owner and pharmacists hold a signing key (Ed25519). Its public half is in their user record
 * on every device; its secret half travels only wrapped under their password (scrypt, then
 * AES-256-GCM), so it is unlocked on whichever till they type the password on. Once a person has
 * a key, every op of the types in `SIGNED_OPS` written in their name carries their signature over
 * the op's own id, time, device, type, people and payload, and every device checks it when it
 * applies the op. An op without a valid signature is kept in the ledger but changes nothing.
 *
 * Both fields are optional additions to version 1 payloads: an older device stores and passes on
 * the payload as written (the hash chain covers the bytes as received) and simply does not check.
 */
import { generateKeyPair, publicKeyFromSecret, signBytes, verifyBytes } from '@dawa/licensing';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { canonicalJson } from './canonical.js';
import { PASSWORD_SCRYPT_PARAMS, type ScryptParams } from './credentials.js';
import type { LedgerOpType, Op } from './ops.js';

/** The op types a person with a signing key must sign. */
export const SIGNED_OPS: ReadonlySet<LedgerOpType> = new Set<LedgerOpType>([
  'user.created',
  'user.updated',
  'user.credential_set',
  'role.permissions_set',
  'setting.changed',
]);

/** The public half and the password-wrapped secret half, as carried in a payload. */
export interface SigningKeyRecord {
  /** Ed25519 public key, 64 hex characters. */
  publicKey: string;
  /** `scrypt$N$r$p$<salt b64url>$<nonce b64url>$<ciphertext b64url>`. */
  wrapped: string;
}

export const PUBLIC_KEY_FORMAT = /^[0-9a-f]{64}$/;
export const SIGNATURE_FORMAT = /^[0-9a-f]{128}$/;
export const WRAPPED_KEY_FORMAT =
  /^scrypt\$\d{1,8}\$\d{1,3}\$\d{1,3}\$[A-Za-z0-9_-]{16,}\$[A-Za-z0-9_-]{16}\$[A-Za-z0-9_-]{40,}$/;

/**
 * What stands in for a wrapped secret key where credentials must not travel (backups, ADR-011):
 * valid in a payload, but it never unlocks (its ciphertext is too short to hold a key).
 */
export const LOCKED_SIGNING_KEY_WRAP =
  'scrypt$65536$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const MIN_N = 2 ** 10;
const MAX_N = 2 ** 20;
const encoder = new TextEncoder();
const WRAP_AAD = encoder.encode('dawa-signing-key-v1');

function toB64u(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64u(text: string): Uint8Array {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

async function wrapKey(password: string, salt: Uint8Array, params: ScryptParams) {
  const raw = await scryptAsync(encoder.encode(password.normalize('NFKC')), salt, {
    N: params.N,
    r: params.r,
    p: params.p,
    dkLen: 32,
  });
  return crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
}

/** A new key for a person, wrapped under the password they just set. */
export async function makeSigningKey(
  password: string,
  params: ScryptParams = PASSWORD_SCRYPT_PARAMS,
): Promise<{ record: SigningKeyRecord; secretKey: string }> {
  const { secretKeyHex } = generateKeyPair();
  return { record: await wrapSigningKey(secretKeyHex, password, params), secretKey: secretKeyHex };
}

/** The same key wrapped under a new password (a person changes their own password). */
export async function wrapSigningKey(
  secretKey: string,
  password: string,
  params: ScryptParams = PASSWORD_SCRYPT_PARAMS,
): Promise<SigningKeyRecord> {
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const key = await wrapKey(password, salt, params);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: WRAP_AAD },
      key,
      hexToBytes(secretKey) as Uint8Array<ArrayBuffer>,
    ),
  );
  const wrapped = [
    'scrypt',
    String(params.N),
    String(params.r),
    String(params.p),
    toB64u(salt),
    toB64u(nonce),
    toB64u(ct),
  ].join('$');
  return { publicKey: publicKeyFromSecret(secretKey), wrapped };
}

/** The secret key, or null when the password is wrong or the record is not one of ours. */
export async function unlockSigningKey(
  record: SigningKeyRecord,
  password: string,
): Promise<string | null> {
  if (!WRAPPED_KEY_FORMAT.test(record.wrapped) || !PUBLIC_KEY_FORMAT.test(record.publicKey)) {
    return null;
  }
  const [, n, r, p, salt, nonce, ct] = record.wrapped.split('$');
  const params = { N: Number(n), r: Number(r), p: Number(p) };
  if (params.N < MIN_N || params.N > MAX_N || (params.N & (params.N - 1)) !== 0) return null;
  try {
    const key = await wrapKey(password, fromB64u(salt ?? ''), params);
    const secret = bytesToHex(
      new Uint8Array(
        await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: fromB64u(nonce ?? '') as Uint8Array<ArrayBuffer>,
            additionalData: WRAP_AAD,
          },
          key,
          fromB64u(ct ?? '') as Uint8Array<ArrayBuffer>,
        ),
      ),
    );
    // The secret must belong to the public key next to it.
    return publicKeyFromSecret(secret) === record.publicKey ? secret : null;
  } catch {
    return null;
  }
}

/** The parts of an op a signature covers. */
export type SignedOpParts = Pick<
  Op,
  'id' | 'hlc' | 'deviceId' | 'type' | 'actorUserId' | 'approverUserId' | 'payload'
>;

/** The exact bytes signed: everything that says what the op is, but not the signature itself. */
export function opSigningMessage(op: SignedOpParts): Uint8Array {
  const { signature: _signature, ...payload } = op.payload as Record<string, unknown>;
  void _signature;
  return encoder.encode(
    canonicalJson({
      v: 'dawa-op-signature-v1',
      id: op.id,
      hlc: op.hlc,
      deviceId: op.deviceId,
      type: op.type,
      actorUserId: op.actorUserId,
      approverUserId: op.approverUserId ?? null,
      payload,
    }),
  );
}

export function signOpMessage(secretKey: string, message: Uint8Array): string {
  return bytesToHex(signBytes(secretKey, message));
}

/** True when the op carries a valid signature by this public key. */
export function opSignatureValid(op: SignedOpParts, publicKey: string): boolean {
  const sig = (op.payload as { signature?: unknown }).signature;
  if (typeof sig !== 'string' || !SIGNATURE_FORMAT.test(sig)) return false;
  if (!PUBLIC_KEY_FORMAT.test(publicKey)) return false;
  return verifyBytes(publicKey, opSigningMessage(op), hexToBytes(sig));
}
