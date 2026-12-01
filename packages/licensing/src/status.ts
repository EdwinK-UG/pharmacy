import type {
  Licence,
  LicenceProfile,
  LicenceType,
  LicenceVerification,
  TenantIdentity,
} from './licence.js';
import { tenantOf } from './licence.js';

/** A subscription keeps selling for this long after it lapses, then goes read-only (PLAN §14.1). */
export const SUBSCRIPTION_GRACE_DAYS = 30;

/**
 * What the product may do. This is the single place the lapse rules live (REVIEW_GUIDE §2):
 *
 * - `unlicensed`   no licence installed: no sales (nothing to print on the receipt)
 * - `invalid`      the licence was edited, is damaged, untrusted or over its seats: **no sales**
 * - `unactivated`  a good licence, but this device is not listed in it: no sales
 * - `active`       everything works
 * - `maintenance_lapsed`  a PERPETUAL licence whose maintenance ended: sales keep working
 *                  forever; only updates and content packs stop
 * - `grace`        a SUBSCRIPTION past its date, inside the 30-day grace: sales keep working
 * - `read_only`    a SUBSCRIPTION past the grace: nothing can be written, data stays readable
 *
 * Exporting data is allowed in EVERY state (`canExport` is always true).
 */
export type LicenceState =
  | 'unlicensed'
  | 'invalid'
  | 'unactivated'
  | 'active'
  | 'maintenance_lapsed'
  | 'grace'
  | 'read_only';

export interface LicenceStatus {
  state: LicenceState;
  canSell: boolean;
  /** False only in `read_only`: every business write is refused (except installing a licence). */
  canWrite: boolean;
  /** Updates and content packs (rule packs, catalogue, models). */
  canUpdate: boolean;
  /** Always true: data is never held hostage (PLAN §14.3). */
  canExport: true;
  /** The file was edited, damaged or untrusted. */
  tampered: boolean;
  message: string;
  licenceId: string | null;
  type: LicenceType | null;
  /** Present only when the signature verified: the one source of identity fields. */
  identity: TenantIdentity | null;
  profile: LicenceProfile | null;
  features: readonly string[];
  showAttribution: boolean;
  seats: number | null;
  /** Subscription: date it was paid up to. */
  validUntil: string | null;
  /** Subscription: last day sales still work. */
  graceEndsOn: string | null;
  /** Perpetual: updates allowed until. */
  maintenanceUntil: string | null;
  /** Whole days until the next lapse boundary (negative once past). Null if nothing lapses. */
  daysRemaining: number | null;
  revision: number | null;
}

export interface EvaluateInput {
  /** `null` means no licence is installed. */
  verification: LicenceVerification | null;
  nowMs: number;
  /** This device. When given, the licence must list it. */
  deviceId?: string | null;
  /** This device's public key; a listed device with a different key is not activated. */
  devicePublicKey?: string | null;
}

const KAMPALA_OFFSET_MS = 3 * 60 * 60 * 1000;

/** The calendar date in Africa/Kampala (UTC+3, no daylight saving). */
export function kampalaDate(nowMs: number): string {
  return new Date(nowMs + KAMPALA_OFFSET_MS).toISOString().slice(0, 10);
}

function dayNumber(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

export function addDays(isoDate: string, days: number): string {
  return new Date((dayNumber(isoDate) + days) * 86_400_000).toISOString().slice(0, 10);
}

export function daysBetween(fromIso: string, toIso: string): number {
  return dayNumber(toIso) - dayNumber(fromIso);
}

const NONE = {
  licenceId: null,
  type: null,
  identity: null,
  profile: null,
  features: [] as readonly string[],
  showAttribution: true,
  seats: null,
  validUntil: null,
  graceEndsOn: null,
  maintenanceUntil: null,
  daysRemaining: null,
  revision: null,
} as const;

function blocked(
  state: LicenceState,
  tampered: boolean,
  message: string,
  extra: Partial<LicenceStatus> = {},
): LicenceStatus {
  return {
    state,
    canSell: false,
    canWrite: true,
    canUpdate: false,
    canExport: true,
    tampered,
    message,
    ...NONE,
    ...extra,
  };
}

function describe(l: Licence): Partial<LicenceStatus> {
  return {
    licenceId: l.licenceId,
    type: l.type,
    identity: tenantOf(l),
    profile: l.licenceProfile,
    features: l.features,
    showAttribution: l.showAttribution,
    seats: l.seats,
    validUntil: l.validUntil,
    maintenanceUntil: l.maintenanceUntil,
    revision: l.revision,
  };
}

export function evaluateLicence(input: EvaluateInput): LicenceStatus {
  const v = input.verification;
  if (v === null) {
    return blocked('unlicensed', false, 'No licence is installed. Install your licence to sell.');
  }
  if (!v.ok) {
    return blocked(
      'invalid',
      true,
      `${v.detail}. Selling is blocked until a valid licence is installed. Your data can still be exported.`,
    );
  }
  const l = v.licence;
  const base = describe(l);

  if (input.deviceId) {
    const listed = l.devices.find((d) => d.deviceId === input.deviceId);
    const keyOk = !input.devicePublicKey || listed?.pubKey === input.devicePublicKey;
    if (!listed || !keyOk) {
      return blocked(
        'unactivated',
        false,
        'This computer is not activated for this licence. Send the activation request code to your supplier.',
        base,
      );
    }
  }

  const today = kampalaDate(input.nowMs);
  if (l.type === 'perpetual') {
    if (l.maintenanceUntil === null || today <= l.maintenanceUntil) {
      return {
        state: 'active',
        canSell: true,
        canWrite: true,
        canUpdate: true,
        canExport: true,
        tampered: false,
        message: 'Licence active.',
        ...NONE,
        ...base,
        daysRemaining: l.maintenanceUntil ? daysBetween(today, l.maintenanceUntil) : null,
      };
    }
    // Maintenance ended: the installed version keeps working forever (PLAN §14.1).
    return {
      state: 'maintenance_lapsed',
      canSell: true,
      canWrite: true,
      canUpdate: false,
      canExport: true,
      tampered: false,
      message: `Maintenance ended on ${l.maintenanceUntil}. Selling is not affected; updates and content packs need a maintenance plan.`,
      ...NONE,
      ...base,
      daysRemaining: daysBetween(today, l.maintenanceUntil),
    };
  }

  const validUntil = l.validUntil as string;
  const graceEndsOn = addDays(validUntil, SUBSCRIPTION_GRACE_DAYS);
  if (today <= validUntil) {
    return {
      state: 'active',
      canSell: true,
      canWrite: true,
      canUpdate: true,
      canExport: true,
      tampered: false,
      message: 'Subscription active.',
      ...NONE,
      ...base,
      graceEndsOn,
      daysRemaining: daysBetween(today, validUntil),
    };
  }
  if (today <= graceEndsOn) {
    return {
      state: 'grace',
      canSell: true,
      canWrite: true,
      canUpdate: false,
      canExport: true,
      tampered: false,
      message: `Subscription ended on ${validUntil}. Selling continues until ${graceEndsOn}; renew to avoid read-only mode.`,
      ...NONE,
      ...base,
      graceEndsOn,
      daysRemaining: daysBetween(today, graceEndsOn),
    };
  }
  return {
    state: 'read_only',
    canSell: false,
    canWrite: false,
    canUpdate: false,
    canExport: true,
    tampered: false,
    message: `Subscription lapsed on ${validUntil} and the grace period ended ${graceEndsOn}. The system is read-only; export your data any time, or renew to sell again.`,
    ...NONE,
    ...base,
    graceEndsOn,
    daysRemaining: daysBetween(today, graceEndsOn),
  };
}
