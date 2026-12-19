import type { LedgerDatabase } from '@dawa/db';
import {
  evaluateLicence,
  verifyLicence,
  type Licence,
  type LicenceStatus,
  type LicenceVerification,
} from '@dawa/licensing';
import type { Kysely, Transaction } from 'kysely';
import type { LedgerOpPayloadMap, LedgerOpType } from './ops.js';

type Reader = Pick<Kysely<LedgerDatabase>, 'selectFrom'> | Transaction<LedgerDatabase>;

/**
 * Licensing enforcement, in the core so a UI change cannot bypass it (PLAN §16 rule 10).
 *
 * What a licence state refuses (the rules are decided by `@dawa/licensing` `evaluateLicence`):
 *  - sales (`sale.completed`, `wholesale.invoice_issued`) when `canSell` is false: no licence,
 *    an edited/damaged/untrusted licence, a device that is not activated, a lapsed subscription
 *    past its 30-day grace, or an end-user agreement that has not been accepted;
 *  - every business write in `read_only` (subscription past grace), except the allow-list below;
 *  - NOTHING is refused for a perpetual licence whose maintenance expired.
 * Exporting data never goes through the command bus, so it can never be blocked.
 */
export interface LicencePolicy {
  /** Ed25519 public keys (hex) compiled into the app. An empty list trusts nothing. */
  trustedPublicKeys: readonly string[];
  /** This installation's device public key (hex): a licence must list this device AND key. */
  devicePublicKey?: string | null;
  /** The EULA version that must be accepted before selling. Null: no agreement required. */
  requiredEulaVersion?: string | null;
  /**
   * True ONLY in a test build (staging or preview): the built-in TEST licence key and test licence
   * are then trusted. Omitted or false (every production build, and every caller that does not
   * opt in) rejects them, whatever keys are in `trustedPublicKeys` (ADR-016).
   */
  allowTestLicence?: boolean;
}

/** Opt-out for unit tests and offline tooling that has no licence. Apps must never use it. */
export type LicenceEnforcement = LicencePolicy | 'unenforced';

export const SALE_OP_TYPES: ReadonlySet<LedgerOpType> = new Set<LedgerOpType>([
  'sale.completed',
  'wholesale.invoice_issued',
]);

/** Still allowed when the system is read-only: fixing the licence, and background upkeep. */
export const READ_ONLY_ALLOWED_OPS: ReadonlySet<LedgerOpType> = new Set<LedgerOpType>([
  'licence.installed',
  'eula.accepted',
  'user.credential_set',
  'duty.ended',
  'shift.closed',
  'alert.raised',
  'alert.resolved',
  'alert.read',
  'alert.dismissed',
  'notification_pref.set',
  'outbox.queued',
  'outbox.status_changed',
  // Backing up and restoring never depend on the licence ("export always works").
  'backup.completed',
  'ledger.restored',
  'ledger.started_over',
]);

export type LicenceBlockCode = LicenceStatus['state'] | 'eula_required';

export class LicenceBlockedError extends Error {
  constructor(
    readonly code: LicenceBlockCode,
    message: string,
    readonly status: LicenceStatus,
  ) {
    super(message);
    this.name = 'LicenceBlockedError';
  }
}

/** A licence the owner tried to install was refused (bad signature, older revision, other pharmacy…). */
export class LicenceInstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LicenceInstallError';
  }
}

// Verification is a pure function of (file text, trusted keys). Cache the last few results so the
// signature is checked once per file, not once per sale.
const verifyCache = new Map<string, LicenceVerification>();

export function verifyLicenceCached(
  raw: string,
  keys: readonly string[],
  allowTestLicence = false,
): LicenceVerification {
  const cacheKey = `${allowTestLicence ? 'test' : 'prod'}|${keys.join(',')}|${raw}`;
  const hit = verifyCache.get(cacheKey);
  if (hit) return hit;
  const result = verifyLicence(raw, keys, { allowTestLicence });
  if (verifyCache.size > 16) verifyCache.clear();
  verifyCache.set(cacheKey, result);
  return result;
}

export interface StoredLicence {
  rawJson: string;
  installedAt: string;
}

export async function readStoredLicence(db: Reader): Promise<StoredLicence | null> {
  const row = await db
    .selectFrom('licence_state')
    .select(['raw_json', 'installed_at'])
    .where('id', '=', 'current')
    .executeTakeFirst();
  return row ? { rawJson: row.raw_json, installedAt: row.installed_at } : null;
}

export async function hasAcceptedEula(db: Reader, version: string): Promise<boolean> {
  const row = await db
    .selectFrom('eula_acceptances')
    .select('id')
    .where('eula_version', '=', version)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

export interface LicenceReadout {
  status: LicenceStatus;
  /** False while the required EULA version has not been accepted. */
  eulaAccepted: boolean;
  licence: Licence | null;
}

/**
 * The current licence state, re-verified from the stored file on every call.
 *
 * Clock note: `nowMs` is the PC clock. Winding it back can delay a subscription's lapse. The bus
 * does NOT floor it to the ledger's newest timestamp, because a clock that was once set far
 * forward by mistake would then lock a pharmacy out with no way to recover. The skew is shown to
 * the owner instead (`clockBehindMs`), and the online monthly refresh (Phase 3) is the control.
 */
export async function readLicence(
  db: Reader,
  policy: LicencePolicy,
  deviceId: string,
  nowMs: number,
): Promise<LicenceReadout> {
  // The licence and the EULA acceptance in one statement (R1-P5: an enforced till runs this on
  // every op, and each statement is a round trip to the SQLite worker or over Tauri IPC).
  const version = policy.requiredEulaVersion;
  const row = await db
    .selectFrom('licence_state')
    .select((eb) => [
      'raw_json',
      eb
        .exists(
          eb
            .selectFrom('eula_acceptances')
            .select('id')
            .where('eula_version', '=', version ?? ''),
        )
        .as('eula'),
    ])
    .where('id', '=', 'current')
    .executeTakeFirst();
  const verification = row
    ? verifyLicenceCached(row.raw_json, policy.trustedPublicKeys, policy.allowTestLicence === true)
    : null;
  const status = evaluateLicence({
    verification,
    nowMs,
    deviceId,
    devicePublicKey: policy.devicePublicKey ?? null,
  });
  const eulaAccepted = !version || (row ? Boolean(row.eula) : await hasAcceptedEula(db, version));
  return { status, eulaAccepted, licence: verification?.ok ? verification.licence : null };
}

/** Throws `LicenceBlockedError` when the licence state does not allow this op. */
export async function enforceLicence(
  db: Reader,
  policy: LicencePolicy,
  deviceId: string,
  type: LedgerOpType,
  nowMs: number,
): Promise<void> {
  const isSale = SALE_OP_TYPES.has(type);
  const { status, eulaAccepted } = await readLicence(db, policy, deviceId, nowMs);
  if (!status.canWrite && !READ_ONLY_ALLOWED_OPS.has(type)) {
    throw new LicenceBlockedError(status.state, status.message, status);
  }
  if (isSale && !status.canSell) {
    throw new LicenceBlockedError(status.state, status.message, status);
  }
  if (isSale && !eulaAccepted) {
    throw new LicenceBlockedError(
      'eula_required',
      'The licence agreement has not been accepted on this system yet. Selling is blocked until it is.',
      status,
    );
  }
}

/**
 * Checks a licence file before it is accepted into the ledger: a valid signature from a trusted
 * key, never older than what is installed, and never for a different pharmacy.
 */
export async function guardLicenceInstall(
  db: Reader,
  policy: LicencePolicy,
  payload: LedgerOpPayloadMap['licence.installed'],
): Promise<void> {
  const v = verifyLicence(payload.licenceJson, policy.trustedPublicKeys, {
    allowTestLicence: policy.allowTestLicence === true,
  });
  if (!v.ok) throw new LicenceInstallError(`This licence cannot be installed: ${v.detail}`);
  const stored = await readStoredLicence(db);
  if (!stored) return;
  const current = verifyLicenceCached(
    stored.rawJson,
    policy.trustedPublicKeys,
    policy.allowTestLicence === true,
  );
  if (!current.ok) return; // replacing a damaged licence is exactly what this op is for
  const next = v.licence;
  const old = current.licence;
  if (next.licenceId === old.licenceId) {
    if (next.revision < old.revision) {
      throw new LicenceInstallError(
        `This licence file (revision ${String(next.revision)}) is older than the one installed (revision ${String(old.revision)})`,
      );
    }
    return;
  }
  // A different licence id is a re-issue for the SAME pharmacy only (identity continuity).
  if (next.tenant.premisesLicenceNo !== old.tenant.premisesLicenceNo) {
    throw new LicenceInstallError(
      `This licence is for ${next.tenant.legalName} (${next.tenant.premisesLicenceNo}), not for this pharmacy`,
    );
  }
}
