import { scryptAsync } from '@noble/hashes/scrypt.js';
import { randomBytes } from '@noble/hashes/utils.js';

/**
 * PIN and password hashing (PLAN §13, ADR-009).
 *
 * scrypt (RFC 7914) with a random 16-byte salt per credential, via the audited, pure-JS
 * `@noble/hashes` (no WASM, no CSP changes, identical in the browser, Node and Tauri). The hash
 * is stored as a self-describing string, so the cost can be raised later without breaking
 * existing credentials (`needsRehash`):
 *
 *     scrypt$<N>$<r>$<p>$<salt base64url>$<key base64url>
 *
 * The plain PIN or password is never stored, logged or put in an op: only this string is.
 */

export interface ScryptParams {
  /** CPU/memory cost, a power of two. */
  N: number;
  r: number;
  p: number;
}

/**
 * A 4-6 digit PIN has at most ~1.1M values, so the hash cannot make it strong: the real defences
 * are the attempt limiter and the inactivity lock. N = 2^14 (16 MiB) verifies in about 60 ms in Node; the 4 GB Windows 10
 * reference PC is still to be measured (RUNBOOK, M14).
 */
export const PIN_SCRYPT_PARAMS: ScryptParams = { N: 2 ** 14, r: 8, p: 1 };
/** Passwords are rare (admin sign-in and step-up), so they take the stronger setting. */
export const PASSWORD_SCRYPT_PARAMS: ScryptParams = { N: 2 ** 16, r: 8, p: 1 };
/** Never accept a stored hash weaker than this (guards against junk in a synced op). */
export const MIN_SCRYPT_N = 2 ** 10;
const MAX_SCRYPT_N = 2 ** 20;
const KEY_BYTES = 32;
const SALT_BYTES = 16;

export const HASH_FORMAT =
  /^scrypt\$\d{1,8}\$\d{1,3}\$\d{1,3}\$[A-Za-z0-9_-]{16,}\$[A-Za-z0-9_-]{32,}$/;

/**
 * The placeholder that stands in for a PIN or password hash wherever credentials must not travel:
 * in backups (ADR-011) and in anything restored from one. It has the exact format of a real hash,
 * so every op payload schema and projection rebuild still accepts it, but it can never match any
 * PIN or password (`verifySecret` refuses it outright, and its key is all zeros). A user whose
 * credential is this value has no usable credential: the owner sets a new one.
 */
export const LOCKED_CREDENTIAL_HASH =
  'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

export function isLockedCredentialHash(hash: string | null | undefined): boolean {
  return hash === LOCKED_CREDENTIAL_HASH;
}

/** A real (not placeholder, not missing) credential hash is stored. */
export function hasUsableCredentialHash(hash: string | null | undefined): hash is string {
  return typeof hash === 'string' && hash !== '' && hash !== LOCKED_CREDENTIAL_HASH;
}

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** Compares two byte strings without an early exit, so timing does not reveal the match length. */
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 1 && (n & (n - 1)) === 0;
}

export interface ParsedHash extends ScryptParams {
  salt: Uint8Array;
  key: Uint8Array;
}

export function parseCredentialHash(encoded: string): ParsedHash | null {
  if (!HASH_FORMAT.test(encoded)) return null;
  const [, n, r, p, salt, key] = encoded.split('$');
  const params = { N: Number(n), r: Number(r), p: Number(p) };
  if (!isPowerOfTwo(params.N) || params.N < MIN_SCRYPT_N || params.N > MAX_SCRYPT_N) return null;
  if (params.r < 1 || params.r > 32 || params.p < 1 || params.p > 16) return null;
  return { ...params, salt: fromBase64Url(salt ?? ''), key: fromBase64Url(key ?? '') };
}

export function isValidCredentialHash(encoded: string): boolean {
  return parseCredentialHash(encoded) !== null;
}

async function derive(secret: string, salt: Uint8Array, params: ScryptParams): Promise<Uint8Array> {
  return scryptAsync(encoder.encode(secret.normalize('NFKC')), salt, {
    N: params.N,
    r: params.r,
    p: params.p,
    dkLen: KEY_BYTES,
    maxmem: 128 * params.N * params.r + 128 * params.r * params.p + 1024 * 1024,
  });
}

/** Hashes a PIN or password with a fresh random salt. */
export async function hashSecret(
  secret: string,
  params: ScryptParams = PIN_SCRYPT_PARAMS,
): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(secret, salt, params);
  return `scrypt$${String(params.N)}$${String(params.r)}$${String(params.p)}$${toBase64Url(salt)}$${toBase64Url(key)}`;
}

/** True when `secret` matches the stored hash. A malformed hash never matches. */
export async function verifySecret(secret: string, encoded: string): Promise<boolean> {
  if (isLockedCredentialHash(encoded)) return false;
  const parsed = parseCredentialHash(encoded);
  if (!parsed) return false;
  const key = await derive(secret, parsed.salt, parsed);
  return constantTimeEqual(key, parsed.key);
}

/** True when the stored hash is weaker than the cost the app currently asks for. */
export function needsRehash(encoded: string, target: ScryptParams): boolean {
  const parsed = parseCredentialHash(encoded);
  if (!parsed) return true;
  return parsed.N < target.N || parsed.r < target.r || parsed.p < target.p;
}

// ---- format rules ------------------------------------------------------------------------

export const PIN_MIN_LENGTH = 4;
export const PIN_MAX_LENGTH = 6;
export const PASSWORD_MIN_LENGTH = 8;

export function isValidPin(pin: string): boolean {
  return /^\d+$/.test(pin) && pin.length >= PIN_MIN_LENGTH && pin.length <= PIN_MAX_LENGTH;
}

export function isValidPassword(password: string): boolean {
  return password.length >= PASSWORD_MIN_LENGTH && password.length <= 200;
}

export function pinProblem(pin: string): string | null {
  if (!/^\d*$/.test(pin)) return 'A PIN has digits only';
  if (pin.length < PIN_MIN_LENGTH || pin.length > PIN_MAX_LENGTH) {
    return `A PIN has ${String(PIN_MIN_LENGTH)} to ${String(PIN_MAX_LENGTH)} digits`;
  }
  return null;
}

export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `A password needs at least ${String(PASSWORD_MIN_LENGTH)} characters`;
  }
  return null;
}
