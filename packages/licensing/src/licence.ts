import { z } from 'zod';
import { canonicalJson } from './canonical.js';
import {
  fromBase64Url,
  isHex32,
  keyIdOf,
  publicKeyFromSecret,
  signBytes,
  toBase64Url,
  verifyBytes,
} from './keys.js';
import { claimsTestLicence, isTestPublicKey } from './test-markers.js';

/**
 * The signed licence file (PLAN §14.4). The pharmacy's identity fields live ONLY here: nothing
 * else in the product may supply a legal name, premises licence number, address or TIN.
 * The signature covers `LICENCE_SIGN_PREFIX + canonicalJson(everything except sig)`.
 */
export const LICENCE_FORMAT_VERSION = 1;
export const LICENCE_SIGN_PREFIX = 'dawa-licence-v1\n';

export const LICENCE_PROFILES = [
  'retail_pharmacy',
  'drug_shop',
  'wholesale_pharmacy',
  'wholesale_and_retail',
] as const;
export type LicenceProfile = (typeof LICENCE_PROFILES)[number];

export type LicenceType = 'perpetual' | 'subscription';

export interface TenantIdentity {
  legalName: string;
  tradingName: string;
  premisesLicenceNo: string;
  address: string;
  /** Optional: omitted from all printed documents when null (PLAN §3.1 principle 6). */
  tin: string | null;
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isoDateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/);
const hex32 = z.string().refine(isHex32, 'expected 64 lowercase hex characters');
const text = z.string().trim().min(1).max(200);

export const LicenceDeviceSchema = z
  .object({
    deviceId: z.string().min(1).max(100),
    pubKey: hex32,
    fingerprintHash: hex32,
    activatedAt: isoDateTime,
  })
  .strict();
export type LicenceDevice = z.infer<typeof LicenceDeviceSchema>;

/**
 * A device taken off the licence while the pharmacy syncs through the cloud (ADR-026, threat
 * model): its key may still verify its earlier ops, but only up to `lastSeq`, whose op hash is
 * `lastHash` ('' when the relay held none of its ops). Every till reads the same bound from the
 * same signed revision, so they all refuse the same ops.
 */
export const LicenceRemovedDeviceSchema = z
  .object({
    deviceId: z.string().min(1).max(100),
    pubKey: hex32,
    lastSeq: z.number().int().min(0),
    lastHash: z.union([hex32, z.literal('')]),
    removedAt: isoDateTime,
  })
  .strict();
export type LicenceRemovedDevice = z.infer<typeof LicenceRemovedDeviceSchema>;

export const LicenceBodySchema = z
  .object({
    v: z.literal(LICENCE_FORMAT_VERSION),
    licenceId: z.string().regex(/^lic_[A-Za-z0-9]{6,40}$/),
    type: z.enum(['perpetual', 'subscription']),
    tenant: z
      .object({
        legalName: text,
        tradingName: text,
        premisesLicenceNo: text,
        address: text,
        tin: z.string().trim().min(1).max(40).nullable(),
      })
      .strict(),
    licenceProfile: z.enum(LICENCE_PROFILES),
    branches: z.number().int().min(1).max(1000),
    seats: z.number().int().min(1).max(1000),
    features: z.array(z.string().min(1).max(40)).max(64),
    /** Perpetual: updates and content packs are allowed until this date. Never blocks sales. */
    maintenanceUntil: isoDate.nullable(),
    /** Subscription: paid up to this date; sales stop 30 days after it. */
    validUntil: isoDate.nullable(),
    /** sha256 of the brand pack's locked fields (info only: the client may restyle). */
    brandPackHash: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .nullable(),
    /** Q14: whether "Powered by" attribution is shown. Removal is a licence term. */
    showAttribution: z.boolean(),
    devices: z.array(LicenceDeviceSchema).max(1000),
    /** Devices removed from a cloud-sync licence, each with the last op its key may sign. */
    removed: z.array(LicenceRemovedDeviceSchema).max(1000).optional(),
    issuedAt: isoDateTime,
    /** Grows with every re-issue (renewal, activation). The app never installs an older one. */
    revision: z.number().int().min(1),
    /** Key id of the signing key (`keyIdOf`), so the app picks the right trusted key. */
    kid: z.string().regex(/^[0-9a-f]{8}$/),
  })
  .strict()
  .superRefine((l, ctx) => {
    if (l.type === 'perpetual' && l.validUntil !== null) {
      ctx.addIssue({ code: 'custom', message: 'A perpetual licence has no validUntil' });
    }
    if (l.type === 'subscription' && l.validUntil === null) {
      ctx.addIssue({ code: 'custom', message: 'A subscription licence needs validUntil' });
    }
    if (l.type === 'subscription' && l.maintenanceUntil !== null) {
      ctx.addIssue({ code: 'custom', message: 'A subscription licence has no maintenanceUntil' });
    }
    const ids = l.devices.map((d) => d.deviceId);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: 'custom', message: 'A device is listed twice' });
    }
  });
export type LicenceBody = z.infer<typeof LicenceBodySchema>;

export const LicenceSigSchema = z.string().regex(/^ed25519:[A-Za-z0-9_-]{86}$/);

export type Licence = LicenceBody & { sig: string };

export function licenceSigningBytes(body: LicenceBody): Uint8Array {
  return new TextEncoder().encode(LICENCE_SIGN_PREFIX + canonicalJson(body));
}

/** Signs a licence body with the vendor's secret key (issuer side only). */
export function signLicence(body: LicenceBody, secretKeyHex: string): Licence {
  const parsed = LicenceBodySchema.parse(body);
  if (parsed.kid !== keyIdOf(publicKeyFromSecret(secretKeyHex))) {
    throw new Error('Licence kid does not match the signing key');
  }
  const sig = signBytes(secretKeyHex, licenceSigningBytes(parsed));
  return { ...parsed, sig: `ed25519:${toBase64Url(sig)}` };
}

export type LicenceVerifyFailure =
  | 'malformed' // not JSON, wrong shape, extra fields
  | 'unknown_key' // signed by a key this app does not trust
  | 'test_licence_not_allowed' // a TEST licence or key, in a build that is not a test build (ADR-016)
  | 'bad_signature' // content or signature altered
  | 'seat_limit'; // signed, but lists more devices than seats

export type LicenceVerification =
  | { ok: true; licence: Licence; keyId: string }
  | { ok: false; reason: LicenceVerifyFailure; detail: string };

/**
 * Verifies a licence file against the trusted public keys embedded in the app. Never throws.
 * Any edit to the file (identity fields, dates, seats, devices) fails `bad_signature`.
 */
export interface VerifyLicenceOptions {
  /**
   * True ONLY in a test build (staging or preview, `DAWA_ENV`): the built-in TEST key and test
   * licence are then accepted. Default false, so every caller that does not opt in (production
   * builds, the vendor CLI, the activation service) rejects them (ADR-016).
   */
  allowTestLicence?: boolean;
}

export function verifyLicence(
  raw: string | unknown,
  trustedPublicKeys: readonly string[],
  options: VerifyLicenceOptions = {},
): LicenceVerification {
  let json: unknown;
  try {
    json = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  } catch {
    return { ok: false, reason: 'malformed', detail: 'The licence is not valid JSON' };
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return { ok: false, reason: 'malformed', detail: 'The licence is not an object' };
  }
  const { sig, ...rest } = json as Record<string, unknown>;
  const sigCheck = LicenceSigSchema.safeParse(sig);
  const body = LicenceBodySchema.safeParse(rest);
  if (!sigCheck.success || !body.success) {
    const issue = !body.success ? body.error.issues[0] : sigCheck.error?.issues[0];
    return {
      ok: false,
      reason: 'malformed',
      detail: `The licence is malformed${issue ? `: ${issue.path.join('.') || 'sig'} ${issue.message}` : ''}`,
    };
  }
  const allowTest = options.allowTestLicence === true;
  // The test key is PUBLIC in effect (ADR-016): outside a test build neither it nor anything that
  // claims to be a test licence is ever trusted, even if the test key was added to the key list.
  if (!allowTest && claimsTestLicence(body.data)) {
    return {
      ok: false,
      reason: 'test_licence_not_allowed',
      detail: 'This is a TEST licence, which this build does not accept',
    };
  }
  const candidates = trustedPublicKeys.filter(
    (k) => isHex32(k) && keyIdOf(k) === body.data.kid && (allowTest || !isTestPublicKey(k)),
  );
  if (candidates.length === 0) {
    return {
      ok: false,
      reason: 'unknown_key',
      detail: 'The licence was not signed by a key this app trusts',
    };
  }
  let signature: Uint8Array;
  try {
    signature = fromBase64Url((sigCheck.data as string).slice('ed25519:'.length));
  } catch {
    return { ok: false, reason: 'malformed', detail: 'The signature is not valid base64url' };
  }
  const message = licenceSigningBytes(body.data);
  const matched = candidates.find((k) => verifyBytes(k, message, signature));
  if (!matched) {
    return {
      ok: false,
      reason: 'bad_signature',
      detail: 'The licence has been changed or its signature is wrong',
    };
  }
  if (body.data.devices.length > body.data.seats) {
    return { ok: false, reason: 'seat_limit', detail: 'The licence lists more devices than seats' };
  }
  return { ok: true, licence: { ...body.data, sig: sigCheck.data }, keyId: keyIdOf(matched) };
}

export function tenantOf(licence: Licence): TenantIdentity {
  const t = licence.tenant;
  return {
    legalName: t.legalName,
    tradingName: t.tradingName,
    premisesLicenceNo: t.premisesLicenceNo,
    address: t.address,
    tin: t.tin,
  };
}
