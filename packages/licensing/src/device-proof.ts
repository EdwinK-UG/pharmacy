import { fromBase64Url, signBytes, toBase64Url, verifyBytes } from './keys.js';
import type { Licence } from './licence.js';

/**
 * A short proof that a request comes from a device the licence lists (ADR-022). A licence file is
 * not a secret (it is emailed and kept on every till), so on its own it cannot authorise a paid
 * online service. The proof is an Ed25519 signature, made with the device key that never leaves
 * the device, over the licence id, the purpose and a time stamp. The Worker checks it against the
 * public key the vendor signed into `licence.devices`.
 */
export const DEVICE_PROOF_PREFIX = 'dawa-device-proof-v1\n';
export const DEVICE_PROOF_MAX_SKEW_MS = 10 * 60 * 1000;

function proofBytes(licenceId: string, purpose: string, deviceId: string, ts: number): Uint8Array {
  return new TextEncoder().encode(
    `${DEVICE_PROOF_PREFIX}${licenceId}\n${purpose}\n${deviceId}\n${String(ts)}`,
  );
}

/** `deviceId.timestampMs.signature` (base64url), for the request header. */
export function createDeviceProof(input: {
  deviceId: string;
  secretKeyHex: string;
  licenceId: string;
  purpose: string;
  nowMs: number;
}): string {
  const sig = signBytes(
    input.secretKeyHex,
    proofBytes(input.licenceId, input.purpose, input.deviceId, input.nowMs),
  );
  return `${input.deviceId}.${String(input.nowMs)}.${toBase64Url(sig)}`;
}

export type DeviceProofResult =
  | { ok: true; deviceId: string }
  | { ok: false; reason: 'malformed' | 'stale' | 'unknown_device' | 'bad_signature' };

export function verifyDeviceProof(
  proof: string,
  licence: Pick<Licence, 'licenceId' | 'devices'>,
  purpose: string,
  nowMs: number,
): DeviceProofResult {
  const parts = proof.split('.');
  if (parts.length < 3) return { ok: false, reason: 'malformed' };
  const sigText = parts[parts.length - 1] as string;
  const tsText = parts[parts.length - 2] as string;
  const deviceId = parts.slice(0, -2).join('.');
  const ts = Number(tsText);
  if (!deviceId || !/^\d{10,16}$/.test(tsText) || !Number.isSafeInteger(ts)) {
    return { ok: false, reason: 'malformed' };
  }
  if (Math.abs(nowMs - ts) > DEVICE_PROOF_MAX_SKEW_MS) return { ok: false, reason: 'stale' };
  const device = licence.devices.find((d) => d.deviceId === deviceId);
  if (!device) return { ok: false, reason: 'unknown_device' };
  let sig: Uint8Array;
  try {
    sig = fromBase64Url(sigText);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  return verifyBytes(device.pubKey, proofBytes(licence.licenceId, purpose, deviceId, ts), sig)
    ? { ok: true, deviceId }
    : { ok: false, reason: 'bad_signature' };
}
