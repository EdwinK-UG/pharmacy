import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hexToBytes } from '@noble/hashes/utils.js';
import { assertHex32 } from './keys.js';

/**
 * X25519 key agreement with the Ed25519 device keys the licence lists (ADR-026, key handoff): a
 * device's Ed25519 key is converted to X25519 (the birational map from Edwards to Montgomery), so
 * a new sync key can be wrapped to each remaining till without any new key being exchanged. A
 * shared secret of all zeros (a low-order point) is refused.
 */
export function x25519PublicOfDevice(publicKeyHex: string): Uint8Array {
  assertHex32(publicKeyHex, 'public key');
  return ed25519.utils.toMontgomery(hexToBytes(publicKeyHex));
}

function checked(shared: Uint8Array): Uint8Array {
  if (shared.every((b) => b === 0)) throw new Error('Key agreement with a low-order point');
  return shared;
}

/** A fresh X25519 key pair, used for one message only. */
export function ephemeralX25519(): { secretKey: Uint8Array; publicKey: Uint8Array } {
  const { secretKey, publicKey } = x25519.keygen();
  return { secretKey, publicKey };
}

/** The sender's side: an ephemeral secret with a device's listed (Ed25519) public key. */
export function x25519WithDevice(
  ephemeralSecret: Uint8Array,
  devicePublicKeyHex: string,
): Uint8Array {
  return checked(x25519.getSharedSecret(ephemeralSecret, x25519PublicOfDevice(devicePublicKeyHex)));
}

/** The receiver's side: this device's (Ed25519) secret with the sender's ephemeral public key. */
export function deviceKeyAgreement(secretKeyHex: string, peerPublicKey: Uint8Array): Uint8Array {
  assertHex32(secretKeyHex, 'secret key');
  if (peerPublicKey.length !== 32) throw new Error('An X25519 public key is 32 bytes');
  const mine = ed25519.utils.toMontgomerySecret(hexToBytes(secretKeyHex));
  return checked(x25519.getSharedSecret(mine, peerPublicKey));
}
