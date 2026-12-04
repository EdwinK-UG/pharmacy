import {
  computeFingerprintHash,
  createActivationRequestCode,
  generateDeviceKeyPair,
  publicKeyFromSecret,
  type DeviceKeyPair,
} from '@dawa/licensing';

/**
 * This installation's device key pair (PLAN §14.3 layer 2). It proves, in the activation request,
 * that the device holds the private key the vendor signs into the licence.
 *
 * Phase 1 keeps the key in browser/app storage on this device (never in the ledger, never in a
 * backup, never synced). Holding it in the OS keystore or TPM (Windows Credential Manager from
 * the Tauri shell) is the Phase 3 hardening step with the online activation service; ADR-010.
 */
const KEY_STORAGE = 'dawa.device.key.v1';
let memoryKey: DeviceKeyPair | null = null;

export function getDeviceKeys(): DeviceKeyPair {
  if (memoryKey) return memoryKey;
  try {
    const stored = window.localStorage.getItem(KEY_STORAGE);
    if (stored) {
      const parsed = JSON.parse(stored) as DeviceKeyPair;
      if (parsed.secretKeyHex && parsed.publicKeyHex === publicKeyFromSecret(parsed.secretKeyHex)) {
        memoryKey = parsed;
        return parsed;
      }
    }
  } catch {
    // fall through: make a fresh key
  }
  const fresh = generateDeviceKeyPair();
  memoryKey = fresh;
  try {
    window.localStorage.setItem(KEY_STORAGE, JSON.stringify(fresh));
  } catch {
    // Storage unavailable (private window): the key lives for this session only.
  }
  return fresh;
}

export function getDevicePublicKey(): string {
  return getDeviceKeys().publicKeyHex;
}

/** Browser/platform facts. The desktop shell can add a machine id later (a stronger binding). */
export function getFingerprintHash(): string {
  const n = typeof navigator === 'undefined' ? null : navigator;
  const s = typeof screen === 'undefined' ? null : screen;
  return computeFingerprintHash([
    n?.platform ?? 'unknown-platform',
    String(n?.hardwareConcurrency ?? 0),
    String(s?.width ?? 0),
    String(s?.height ?? 0),
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  ]);
}

function randomNonceHex(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** `_seq` only exists so callers can ask for a fresh code (new nonce) after an install. */
export function makeActivationRequestCode(
  deviceId: string,
  licenceId: string | null,
  _seq = 0,
  /** From `joinProofFor`: the device scanned this pharmacy's code (#88). */
  joinProof?: string,
): string {
  void _seq;
  return createActivationRequestCode(
    {
      deviceId,
      secretKeyHex: getDeviceKeys().secretKeyHex,
      fingerprintHash: getFingerprintHash(),
    },
    {
      licenceId,
      nowMs: Date.now(),
      nonceHex: randomNonceHex(),
      ...(joinProof ? { joinProof } : {}),
    },
  );
}

/**
 * Proof for the activation request that this device scanned a live code of the pharmacy (#88):
 * made with the pairing token from the QR, this device's id and public key. The vendor's tool asks
 * the relay to check it before signing this device into the licence.
 */
export async function joinProofFor(
  pairingToken: string,
  licenceId: string,
  deviceId: string,
): Promise<string> {
  const { pairingJoinProof, sha256Hex } = await import('@dawa/sync');
  return pairingJoinProof(await sha256Hex(pairingToken), licenceId, deviceId, getDevicePublicKey());
}
