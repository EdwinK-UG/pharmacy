import { fromBase64Url, signBytes, toBase64Url, verifyBytes } from './keys.js';
import type { Licence } from './licence.js';

/**
 * A short proof that a request comes from a device the licence lists (ADR-022). A licence file is
 * not a secret (it is emailed and kept on every till), so on its own it cannot authorise a paid
 * online service. The proof is an Ed25519 signature, made with the device key that never leaves
 * the device, over the licence id, the purpose and a time stamp. The Worker checks it against the
 * public key the vendor signed into `licence.devices`.
 */
export const DEVICE_PROOF_PREFIX = 'dawa-device-proof-v2\n';
/** Two minutes either way: a proof is for one request, not a session. */
export const DEVICE_PROOF_MAX_SKEW_MS = 2 * 60 * 1000;

function proofBytes(
  licenceId: string,
  purpose: string,
  deviceId: string,
  ts: number,
  nonce: string,
  bind: string,
): Uint8Array {
  return new TextEncoder().encode(
    `${DEVICE_PROOF_PREFIX}${licenceId}\n${purpose}\n${deviceId}\n${String(ts)}\n${nonce}\n${bind}`,
  );
}

/** A fresh random nonce for one proof (hex). */
export function newProofNonce(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * `deviceId.timestampMs.nonce.bind.signature`, for the request header. `bind` is a hash of what the
 * request carries (the kind and the image bytes), so the proof cannot be replayed with other
 * photos; the receiver also remembers each nonce, so it cannot be replayed at all.
 */
export function createDeviceProof(input: {
  deviceId: string;
  secretKeyHex: string;
  licenceId: string;
  purpose: string;
  nowMs: number;
  /** Hash of the request payload (hex). */
  bind: string;
  nonce?: string;
}): string {
  const nonce = input.nonce ?? newProofNonce();
  const sig = signBytes(
    input.secretKeyHex,
    proofBytes(input.licenceId, input.purpose, input.deviceId, input.nowMs, nonce, input.bind),
  );
  return `${input.deviceId}.${String(input.nowMs)}.${nonce}.${input.bind}.${toBase64Url(sig)}`;
}

export type DeviceProofResult =
  | { ok: true; deviceId: string; nonce: string }
  | {
      ok: false;
      reason: 'malformed' | 'stale' | 'unknown_device' | 'bad_signature' | 'payload_mismatch';
    };

/**
 * The time a proof states it was made (ms), read the way `verifyDeviceProof` reads it; null when
 * the proof is malformed. For a receiver with no trusted clock that takes the proof's own time as
 * "now" (its freshness comes from elsewhere, e.g. a channel's challenge).
 */
export function deviceProofTime(proof: string): number | null {
  const parts = proof.split('.');
  if (parts.length < 5) return null;
  const tsText = parts[parts.length - 4] as string;
  if (!/^\d{10,16}$/.test(tsText)) return null;
  const ts = Number(tsText);
  return Number.isSafeInteger(ts) ? ts : null;
}

export function verifyDeviceProof(
  proof: string,
  licence: Pick<Licence, 'licenceId' | 'devices'>,
  purpose: string,
  nowMs: number,
  /** Hash of the payload the receiver actually got. */
  bind: string,
): DeviceProofResult {
  const parts = proof.split('.');
  if (parts.length < 5) return { ok: false, reason: 'malformed' };
  const sigText = parts[parts.length - 1] as string;
  const claimedBind = parts[parts.length - 2] as string;
  const nonce = parts[parts.length - 3] as string;
  const tsText = parts[parts.length - 4] as string;
  const deviceId = parts.slice(0, -4).join('.');
  const ts = Number(tsText);
  if (
    !deviceId ||
    !/^\d{10,16}$/.test(tsText) ||
    !Number.isSafeInteger(ts) ||
    !/^[0-9a-f]{16,64}$/.test(nonce) ||
    !/^[0-9a-f]{64}$/.test(claimedBind)
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (claimedBind !== bind) return { ok: false, reason: 'payload_mismatch' };
  if (Math.abs(nowMs - ts) > DEVICE_PROOF_MAX_SKEW_MS) return { ok: false, reason: 'stale' };
  const device = licence.devices.find((d) => d.deviceId === deviceId);
  if (!device) return { ok: false, reason: 'unknown_device' };
  let sig: Uint8Array;
  try {
    sig = fromBase64Url(sigText);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  return verifyBytes(
    device.pubKey,
    proofBytes(licence.licenceId, purpose, deviceId, ts, nonce, claimedBind),
    sig,
  )
    ? { ok: true, deviceId, nonce }
    : { ok: false, reason: 'bad_signature' };
}
