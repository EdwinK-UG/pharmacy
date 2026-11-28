import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

/**
 * Ed25519 keys as lowercase hex (secret = 32-byte seed, public = 32 bytes). Real SIGNING keys are
 * generated and kept by the vendor outside this repository (HANDOFF §1, Q11). This package only
 * ever generates keys when a person (or a test) asks for a fresh pair; nothing is committed.
 */
export interface KeyPair {
  secretKeyHex: string;
  publicKeyHex: string;
}

const HEX64 = /^[0-9a-f]{64}$/;

export function isHex32(value: string): boolean {
  return HEX64.test(value);
}

export function generateKeyPair(): KeyPair {
  const { secretKey, publicKey } = ed25519.keygen();
  return { secretKeyHex: bytesToHex(secretKey), publicKeyHex: bytesToHex(publicKey) };
}

export function publicKeyFromSecret(secretKeyHex: string): string {
  assertHex32(secretKeyHex, 'secret key');
  return bytesToHex(ed25519.getPublicKey(hexToBytes(secretKeyHex)));
}

/** Short identifier of a public key, written into the licence so the app picks the right key. */
export function keyIdOf(publicKeyHex: string): string {
  assertHex32(publicKeyHex, 'public key');
  return bytesToHex(sha256(hexToBytes(publicKeyHex))).slice(0, 8);
}

export function assertHex32(value: string, what: string): void {
  if (!isHex32(value)) throw new TypeError(`Invalid ${what}: expected 64 lowercase hex characters`);
}

export function sha256Hex(text: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(text)));
}

export function signBytes(secretKeyHex: string, message: Uint8Array): Uint8Array {
  assertHex32(secretKeyHex, 'secret key');
  return ed25519.sign(message, hexToBytes(secretKeyHex));
}

export function verifyBytes(
  publicKeyHex: string,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (!isHex32(publicKeyHex) || signature.length !== 64) return false;
  try {
    // Strict RFC 8032 verification; the Rust verifier uses `verify_strict` too.
    return ed25519.verify(signature, message, hexToBytes(publicKeyHex), { zip215: false });
  } catch {
    return false;
  }
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new TypeError('Not base64url');
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
