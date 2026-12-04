import { randomBytes } from '@noble/hashes/utils.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { keyIdOf, publicKeyFromSecret } from './keys.js';
import {
  LICENCE_FORMAT_VERSION,
  signLicence,
  type Licence,
  type LicenceBody,
  type LicenceProfile,
  type LicenceType,
  type TenantIdentity,
} from './licence.js';

/** Default feature flags for the pilot ("Own it") build. */
export const DEFAULT_FEATURES: readonly string[] = ['pos', 'receiving', 'wholesale', 'alerts'];

/**
 * The feature that switches cloud reading on (the paid "DawaTill Plus" tier, ADR-022). It is NOT in
 * DEFAULT_FEATURES: a licence gets it only when the vendor issues it that way (`--cloud-reading`).
 */
export const CLOUD_READING_FEATURE = 'cloud-reading';

export function newLicenceId(): string {
  return `lic_${bytesToHex(randomBytes(10))}`;
}

export interface IssueOptions {
  licenceId?: string;
  type: LicenceType;
  tenant: TenantIdentity;
  licenceProfile: LicenceProfile;
  branches?: number;
  seats: number;
  features?: readonly string[];
  /** Perpetual: updates allowed until (YYYY-MM-DD). Omit for none. */
  maintenanceUntil?: string | null;
  /** Subscription: paid up to (YYYY-MM-DD). */
  validUntil?: string | null;
  brandPackHash?: string | null;
  showAttribution?: boolean;
  nowMs: number;
}

/** Builds and signs a new licence (revision 1, no devices yet). Vendor-side only. */
export function issueLicence(opts: IssueOptions, secretKeyHex: string): Licence {
  const body: LicenceBody = {
    v: LICENCE_FORMAT_VERSION,
    licenceId: opts.licenceId ?? newLicenceId(),
    type: opts.type,
    tenant: { ...opts.tenant },
    licenceProfile: opts.licenceProfile,
    branches: opts.branches ?? 1,
    seats: opts.seats,
    features: [...(opts.features ?? DEFAULT_FEATURES)],
    maintenanceUntil: opts.type === 'perpetual' ? (opts.maintenanceUntil ?? null) : null,
    validUntil: opts.type === 'subscription' ? (opts.validUntil ?? null) : null,
    brandPackHash: opts.brandPackHash ?? null,
    showAttribution: opts.showAttribution ?? true,
    devices: [],
    issuedAt: new Date(opts.nowMs).toISOString(),
    revision: 1,
    kid: keyIdOf(publicKeyFromSecret(secretKeyHex)),
  };
  return signLicence(body, secretKeyHex);
}
