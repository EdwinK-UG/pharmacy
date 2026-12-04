import { z } from 'zod';
import { canonicalJson } from './canonical.js';
import {
  fromBase64Url,
  generateKeyPair,
  isHex32,
  keyIdOf,
  publicKeyFromSecret,
  sha256Hex,
  signBytes,
  toBase64Url,
  verifyBytes,
  type KeyPair,
} from './keys.js';
import {
  LicenceBodySchema,
  signLicence,
  verifyLicence,
  type Licence,
  type LicenceBody,
} from './licence.js';

/**
 * Device activation (PLAN §14.3 layer 2). Each installation has a device key pair. Activation
 * means the vendor signs the device's public key and a hardware fingerprint hash INTO the licence.
 *
 * Offline flow (no internet needed, works over SMS / WhatsApp / a phone call):
 *   1. the app shows an **activation request code** (`DAWA-REQ-…`), signed by the device key to
 *      prove the device holds the private key;
 *   2. the pharmacy sends it to the vendor, who runs `dawa-licence sign-activation`;
 *   3. the vendor sends back the re-signed licence (`DAWA-LIC-…` code, or the file itself);
 *   4. the app installs it. The seat limit is enforced by the issuer and re-checked by every app.
 *
 * The online activation service is Phase 3; it will run the same `activateDevice` function.
 */
export const ACTIVATION_SIGN_PREFIX = 'dawa-activation-v1\n';
export const REQUEST_CODE_PREFIX = 'DAWA-REQ-';
export const LICENCE_CODE_PREFIX = 'DAWA-LIC-';

export type DeviceKeyPair = KeyPair;

export function generateDeviceKeyPair(): DeviceKeyPair {
  return generateKeyPair();
}

/**
 * A stable hash of whatever hardware or platform facts the shell can read (machine id, OS,
 * CPU count, screen…). A fingerprint change on a listed key is only a warning: the device KEY is
 * the binding. The Tauri shell supplies a machine id; the PWA can only offer browser facts.
 */
export function computeFingerprintHash(components: readonly string[]): string {
  return sha256Hex(`dawa-fp-v1\n${components.map((c) => c.trim().toLowerCase()).join('\n')}`);
}

export const ActivationRequestSchema = z
  .object({
    v: z.literal(1),
    deviceId: z.string().min(1).max(100),
    pubKey: z.string().refine(isHex32),
    fingerprintHash: z.string().refine(isHex32),
    /** Optional hint for the vendor: which licence this is for. */
    licenceId: z.string().nullable(),
    requestedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/),
    nonce: z.string().regex(/^[0-9a-f]{16}$/),
    /**
     * Proof that the device scanned a live pairing code of the pharmacy (`pairingJoinProof` of
     * @dawa/sync, #88): the vendor's tool asks the relay to check it before signing a device into a
     * cloud-sync licence. Absent on a device set up without a code (a pharmacy's first computer).
     */
    join: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();
export type ActivationRequest = z.infer<typeof ActivationRequestSchema>;

function requestBytes(req: ActivationRequest): Uint8Array {
  return new TextEncoder().encode(ACTIVATION_SIGN_PREFIX + canonicalJson(req));
}

/** Builds the code the pharmacy sends to the vendor. Signed with the device's own key. */
export function createActivationRequestCode(
  device: { deviceId: string; secretKeyHex: string; fingerprintHash: string },
  opts: { licenceId?: string | null; nowMs: number; nonceHex: string; joinProof?: string },
): string {
  const req = ActivationRequestSchema.parse({
    v: 1,
    deviceId: device.deviceId,
    pubKey: publicKeyFromSecret(device.secretKeyHex),
    fingerprintHash: device.fingerprintHash,
    licenceId: opts.licenceId ?? null,
    requestedAt: new Date(opts.nowMs).toISOString(),
    nonce: opts.nonceHex,
    ...(opts.joinProof ? { join: opts.joinProof } : {}),
  });
  const sig = toBase64Url(signBytes(device.secretKeyHex, requestBytes(req)));
  return (
    REQUEST_CODE_PREFIX + toBase64Url(new TextEncoder().encode(JSON.stringify({ r: req, s: sig })))
  );
}

export class ActivationError extends Error {
  constructor(
    readonly code: 'bad_request' | 'seat_limit' | 'licence_mismatch' | 'bad_licence',
    message: string,
  ) {
    super(message);
    this.name = 'ActivationError';
  }
}

/** Decodes and verifies a request code (the device signature proves it holds the private key). */
export function parseActivationRequestCode(code: string): ActivationRequest {
  const trimmed = code.replace(/\s+/g, '');
  if (!trimmed.startsWith(REQUEST_CODE_PREFIX)) {
    throw new ActivationError('bad_request', 'Not an activation request code');
  }
  try {
    const decoded = JSON.parse(
      new TextDecoder().decode(fromBase64Url(trimmed.slice(REQUEST_CODE_PREFIX.length))),
    ) as { r: unknown; s: string };
    const req = ActivationRequestSchema.parse(decoded.r);
    if (!verifyBytes(req.pubKey, requestBytes(req), fromBase64Url(decoded.s))) {
      throw new ActivationError('bad_request', 'The request signature is wrong');
    }
    return req;
  } catch (e) {
    if (e instanceof ActivationError) throw e;
    throw new ActivationError('bad_request', 'The activation request code is damaged');
  }
}

export interface ActivateOptions {
  nowMs: number;
  /** Public key(s) the issuer trusts for verifying the licence it is about to extend. */
  signerPublicKeyHex: string;
}

/**
 * Issuer side: adds (or replaces, if the same device id re-activates after a hardware or key
 * change) a device in the licence and re-signs it. Refuses when the seats are full.
 */
export function activateDevice(
  licence: Licence,
  request: ActivationRequest,
  secretKeyHex: string,
  opts: ActivateOptions,
): Licence {
  const checked = verifyLicence(licence, [opts.signerPublicKeyHex]);
  if (!checked.ok) throw new ActivationError('bad_licence', checked.detail);
  if (request.licenceId && request.licenceId !== licence.licenceId) {
    throw new ActivationError(
      'licence_mismatch',
      `This request is for ${request.licenceId}, not ${licence.licenceId}`,
    );
  }
  const others = licence.devices.filter((d) => d.deviceId !== request.deviceId);
  if (others.length >= licence.seats) {
    throw new ActivationError(
      'seat_limit',
      `All ${String(licence.seats)} seat(s) are in use. Remove a device first.`,
    );
  }
  const existing = licence.devices.find((d) => d.deviceId === request.deviceId);
  // A device added back with the key it was removed with: its old removal bound no longer
  // applies (a new removal records a new one). A bound for another key of that id stays.
  const removed = licence.removed?.filter(
    (r) => !(r.deviceId === request.deviceId && r.pubKey === request.pubKey),
  );
  const device = {
    deviceId: request.deviceId,
    pubKey: request.pubKey,
    fingerprintHash: request.fingerprintHash,
    activatedAt: existing?.activatedAt ?? new Date(opts.nowMs).toISOString(),
  };
  return reissue(
    licence,
    { devices: [...others, device], ...(removed ? { removed } : {}) },
    secretKeyHex,
    opts.nowMs,
  );
}

/** Issuer side: frees a seat (a retired PC). */
export function removeDevice(
  licence: Licence,
  deviceId: string,
  secretKeyHex: string,
  nowMs: number,
  /**
   * On a cloud-sync licence: the device's last op the relay holds (ADR-026). Recorded with its
   * key, so every till refuses that key's ops beyond it.
   */
  bound?: { lastSeq: number; lastHash: string },
): Licence {
  const gone = licence.devices.find((d) => d.deviceId === deviceId);
  if (!gone) {
    throw new ActivationError('bad_request', `Device ${deviceId} is not in this licence`);
  }
  const removed = bound
    ? [
        ...(licence.removed ?? []).filter(
          (r) => !(r.deviceId === deviceId && r.pubKey === gone.pubKey),
        ),
        {
          deviceId,
          pubKey: gone.pubKey,
          lastSeq: bound.lastSeq,
          lastHash: bound.lastHash,
          removedAt: new Date(nowMs).toISOString(),
        },
      ]
    : licence.removed;
  return reissue(
    licence,
    {
      devices: licence.devices.filter((d) => d.deviceId !== deviceId),
      ...(removed ? { removed } : {}),
    },
    secretKeyHex,
    nowMs,
  );
}

/** Re-signs a licence with changes and the next revision (renewal, activation, edits by us). */
export function reissue(
  licence: Licence,
  changes: Partial<Omit<LicenceBody, 'v' | 'licenceId' | 'revision' | 'issuedAt' | 'kid'>>,
  secretKeyHex: string,
  nowMs: number,
): Licence {
  const { sig: _sig, ...body } = licence;
  void _sig;
  return signLicence(
    LicenceBodySchema.parse({
      ...body,
      ...changes,
      revision: licence.revision + 1,
      issuedAt: new Date(nowMs).toISOString(),
      kid: keyIdOf(publicKeyFromSecret(secretKeyHex)),
    }),
    secretKeyHex,
  );
}

/** The text sent back to the pharmacy: the whole licence as one pasteable code. */
export function encodeLicenceCode(licence: Licence): string {
  return LICENCE_CODE_PREFIX + toBase64Url(new TextEncoder().encode(JSON.stringify(licence)));
}

/** Accepts the licence JSON text or a `DAWA-LIC-…` code (whitespace and line breaks tolerated). */
export function decodeLicenceInput(input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith('{')) return trimmed;
  const compact = trimmed.replace(/\s+/g, '');
  if (compact.startsWith(LICENCE_CODE_PREFIX)) {
    try {
      return new TextDecoder().decode(fromBase64Url(compact.slice(LICENCE_CODE_PREFIX.length)));
    } catch {
      throw new ActivationError('bad_licence', 'The licence code is damaged');
    }
  }
  throw new ActivationError('bad_licence', 'Paste the licence file text or the DAWA-LIC code');
}

/** The licence feature that lets devices sync through the cloud (ADR-025, ADR-026). */
export const CLOUD_SYNC_LICENCE_FEATURE = 'cloud-sync';

/**
 * What signing this request would do to the licence, for the vendor's checks (#88):
 * - `resign`: the device is already listed with this very key (nothing changes hands);
 * - `first`: the licence lists no device yet (a pharmacy's first computer, set up without a code);
 * - `replace`: the device id is listed with ANOTHER key. Signing would hand that device's seat to
 *   whoever holds the new key, and a device id is not secret (it is in every pairing code);
 * - `new`: a further device.
 */
export type ActivationKind = 'resign' | 'first' | 'replace' | 'new';

export function activationKind(licence: Licence, request: ActivationRequest): ActivationKind {
  const listed = licence.devices.find((d) => d.deviceId === request.deviceId);
  if (listed) return listed.pubKey === request.pubKey ? 'resign' : 'replace';
  return licence.devices.length === 0 ? 'first' : 'new';
}

/**
 * Whether signing this request needs the relay's pairing check (#88): a further device of a
 * cloud-sync licence. (A key replacement needs the explicit `--replace-device-key` instead.)
 */
export function pairingCheckNeeded(licence: Licence, request: ActivationRequest): boolean {
  return (
    licence.features.includes(CLOUD_SYNC_LICENCE_FEATURE) &&
    activationKind(licence, request) === 'new'
  );
}
