import type { LedgerDatabase } from '@dawa/db';
import { makeWatermark, type ExportWatermark } from '@dawa/licensing';
import type { Kysely } from 'kysely';
import { loadRoleTable, loadUser, PermissionDeniedError } from './authorization.js';
import { HASH_FORMAT, LOCKED_CREDENTIAL_HASH } from './credentials.js';
import { LOCKED_SIGNING_KEY_WRAP, WRAPPED_KEY_FORMAT } from './op-signing.js';
import { readStoredLicence } from './licence-gate.js';
import { PERMISSION_LABELS, roleCan } from './permissions.js';

/**
 * "Data export always works" (PLAN §14.1, §14.3): this reads the database directly and never
 * goes through the command bus, so no licence state (lapsed, read-only, tampered, missing) can
 * block it. Every export carries the licence-ID watermark in its metadata (PLAN §14.3 layer 4) so
 * a leaked or resold copy can be traced. M12 backups and M13 PDF/Excel exports reuse
 * `exportMetadata`.
 */
export interface ExportMetadata {
  format: 'dawa-export';
  formatVersion: 1;
  deviceId: string;
  exportedAt: string;
  /** The licence id as claimed by the stored file. `verified` says whether its signature held. */
  licence: { licenceId: string; verified: boolean };
  watermark: ExportWatermark;
  /** Only in a TEST build (ADR-016): "TEST — NOT FOR SALE". Absent from every production export. */
  testStamp?: string;
}

export interface ExportContext {
  deviceId: string;
  nowMs: number;
  /**
   * Who is exporting. Once the ledger has users, the export needs an active user holding
   * `data.export` (owner by default): the file holds every customer, sale and history record.
   * The check does not look at the licence, so "export always works" holds in every licence state.
   * A brand-new ledger with no users is open, as the command bus is (ADR-009 §4).
   */
  actorUserId?: string | null;
  /** Result of the app's verification, when known (the app passes `readLicence().status`). */
  verifiedLicenceId?: string | null;
  /** A test build passes its stamp ("TEST — NOT FOR SALE"); the export then carries it. */
  testStamp?: string | null;
}

/** Best-effort licence id from the stored file, so even a tampered install is traceable. */
async function claimedLicenceId(db: Kysely<LedgerDatabase>): Promise<string | null> {
  const stored = await readStoredLicence(db);
  if (!stored) return null;
  try {
    const id = (JSON.parse(stored.rawJson) as { licenceId?: unknown }).licenceId;
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}

export async function exportMetadata(
  db: Kysely<LedgerDatabase>,
  kind: string,
  reference: string,
  ctx: ExportContext,
): Promise<ExportMetadata> {
  const claimed = await claimedLicenceId(db);
  const licenceId = ctx.verifiedLicenceId ?? claimed;
  return {
    format: 'dawa-export',
    formatVersion: 1,
    deviceId: ctx.deviceId,
    exportedAt: new Date(ctx.nowMs).toISOString(),
    licence: {
      licenceId: licenceId ?? 'lic_unlicensed',
      verified: ctx.verifiedLicenceId != null,
    },
    watermark: makeWatermark(licenceId, kind, reference, ctx.nowMs),
    ...(ctx.testStamp ? { testStamp: ctx.testStamp } : {}),
  };
}

/** Tables a person would want in a spreadsheet; the ops hold everything else. */
const EXPORT_TABLES = [
  'generics',
  'products',
  'product_units',
  'product_barcodes',
  'suppliers',
  'locations',
  'batches',
  'stock_levels',
  'customers',
  'patients',
  'patient_contacts',
  'prescriptions',
  'prescription_items',
  'sales',
  'sale_lines',
  'payments',
  'grns',
  'grn_lines',
  'customer_ledger',
] as const;

/** Throws `PermissionDeniedError` unless this person may export (see `ExportContext.actorUserId`). */
export async function assertMayExport(
  db: Kysely<LedgerDatabase>,
  actorUserId: string | null | undefined,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const anyUser = await trx.selectFrom('users').select('id').limit(1).executeTakeFirst();
    if (!anyUser) return;
    const actor = actorUserId ? await loadUser(trx, actorUserId) : null;
    if (!actor || !actor.active) {
      throw new PermissionDeniedError('unknown_actor', 'Sign in to export your data');
    }
    const table = await loadRoleTable(trx);
    if (!roleCan(table, actor.role, 'data.export')) {
      throw new PermissionDeniedError(
        'denied',
        `${actor.displayName} is not allowed to: ${PERMISSION_LABELS['data.export']}`,
        'data.export',
      );
    }
  });
}

const REDACTED = '[redacted]';

/**
 * Removes every credential hash (PIN and password) from an op payload, wherever it sits. A PIN
 * has few digits, so even a slow hash of it can be guessed offline: it must never leave the
 * device in an export. Returns the payload and whether anything was removed.
 */
export function redactCredentials(
  value: unknown,
  /** What stands in for a hash. Backups pass `LOCKED_CREDENTIAL_HASH`, which keeps the payload valid. */
  replacement: string = REDACTED,
): { value: unknown; redacted: boolean } {
  let redacted = false;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      // A signing key's secret half, wrapped under a password (ADR-035), is left out the same way.
      if (WRAPPED_KEY_FORMAT.test(v)) {
        if (v !== LOCKED_SIGNING_KEY_WRAP) redacted = true;
        return replacement === LOCKED_CREDENTIAL_HASH ? LOCKED_SIGNING_KEY_WRAP : replacement;
      }
      if (!HASH_FORMAT.test(v)) return v;
      // The placeholder is not a secret, so it does not count as redacted; it still gets the same
      // marker, so nothing shaped like a stored hash leaves in an export.
      if (v !== LOCKED_CREDENTIAL_HASH) redacted = true;
      return replacement;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  return { value: walk(value), redacted };
}

/**
 * The full data export: every op (the complete, hash-chained history from which everything can be
 * rebuilt) plus the current tables. **Credentials are never exported**: user rows omit PIN and
 * password hashes, and credential hashes inside op payloads are replaced with "[redacted]" (the
 * op is marked `payloadRedacted`; its stored `hash` is kept so the chain can still be audited
 * against the original ledger). Needs `data.export` once the ledger has users.
 */
export async function buildDataExport(
  db: Kysely<LedgerDatabase>,
  ctx: ExportContext,
): Promise<{ fileName: string; json: string; opCount: number }> {
  await assertMayExport(db, ctx.actorUserId);
  const meta = await exportMetadata(db, 'data-export', ctx.deviceId, ctx);
  const ops = await db
    .selectFrom('ops')
    .selectAll()
    .orderBy('device_id', 'asc')
    .orderBy('seq', 'asc')
    .execute();
  const tables: Record<string, unknown[]> = {};
  for (const t of EXPORT_TABLES) {
    tables[t] = await db.selectFrom(t).selectAll().execute();
  }
  tables['users'] = await db
    .selectFrom('users')
    .select(['id', 'display_name', 'role', 'initials', 'active', 'created_at'])
    .execute();
  const json = JSON.stringify(
    {
      meta,
      ops: ops.map((o) => {
        const { value, redacted } = redactCredentials(JSON.parse(o.payload) as unknown);
        return { ...o, payload: value, ...(redacted ? { payloadRedacted: true } : {}) };
      }),
      tables,
    },
    null,
    1,
  );
  const stamp = meta.exportedAt.slice(0, 10);
  const prefix = ctx.testStamp ? 'TEST-' : '';
  return { fileName: `${prefix}dawa-data-export-${stamp}.json`, json, opCount: ops.length };
}
