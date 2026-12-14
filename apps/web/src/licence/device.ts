import {
  computeFingerprintHash,
  createActivationRequestCode,
  generateDeviceKeyPair,
  publicKeyFromSecret,
  type DeviceKeyPair,
} from '@dawa/licensing';
import { getSecret, setSecret, type SecretName } from '../sync/device-secrets.js';
import type { NativeInvoke } from '../sync/fresh-start.js';

/**
 * This installation's device key pair (PLAN §14.3 layer 2). It proves, in the activation request,
 * that the device holds the private key the vendor signs into the licence.
 *
 * The key stays on this device (never in the ledger, never in a backup, never synced): in the
 * desktop app in the computer's credential store, in a browser in its storage
 * (sync/device-secrets.ts). ADR-010.
 */
const KEY_STORAGE = 'dawa.device.key.v1' satisfies SecretName;
let memoryKey: DeviceKeyPair | null = null;

export function getDeviceKeys(): DeviceKeyPair {
  if (memoryKey) return memoryKey;
  try {
    const stored = getSecret(KEY_STORAGE);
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
    setSecret(KEY_STORAGE, JSON.stringify(fresh));
  } catch {
    // Storage unavailable (private window): the key lives for this session only.
  }
  return fresh;
}

export function getDevicePublicKey(): string {
  return getDeviceKeys().publicKeyHex;
}

/**
 * A hash of this computer's own id, from the desktop shell (`machine.rs`), or null in a browser and
 * wherever the shell cannot read one. Loaded once at start-up, before anything makes a request code.
 */
let machineHash: string | null = null;

export async function loadMachineId(invoke: NativeInvoke | null): Promise<void> {
  machineHash = null;
  if (!invoke) return;
  try {
    const got = await invoke('machine_id_hash');
    if (typeof got === 'string' && /^[0-9a-f]{64}$/.test(got)) machineHash = got;
  } catch {
    // An older shell without the command: keep the browser facts alone.
  }
}

/** For tests. */
export function setMachineIdForTests(hash: string | null): void {
  machineHash = hash;
}

function browserFacts(): string[] {
  const n = typeof navigator === 'undefined' ? null : navigator;
  const s = typeof screen === 'undefined' ? null : screen;
  return [
    n?.platform ?? 'unknown-platform',
    String(n?.hardwareConcurrency ?? 0),
    String(s?.width ?? 0),
    String(s?.height ?? 0),
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  ];
}

/**
 * Browser/platform facts, and on the desktop this computer's own id, which ties the fingerprint to
 * the computer rather than to a copy of the app's files.
 */
export function getFingerprintHash(): string {
  const facts = browserFacts();
  return computeFingerprintHash(machineHash ? [...facts, `machine:${machineHash}`] : facts);
}

/**
 * Whether THIS computer looks like the one the licence lists for this device. Only answered where
 * the computer's own id is known (the desktop app): browser facts alone change with a new screen,
 * so a browser is not checked (null). A licence set up before the id was part of the fingerprint
 * lists the browser facts alone, and those are accepted too.
 */
export function sameComputerAsLicence(listedFingerprint: string): boolean | null {
  if (!machineHash) return null;
  return (
    listedFingerprint === getFingerprintHash() ||
    listedFingerprint === computeFingerprintHash(browserFacts())
  );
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
