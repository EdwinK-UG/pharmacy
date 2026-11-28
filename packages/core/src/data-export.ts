import type { LedgerDatabase } from '@dawa/db';
import { makeWatermark, type ExportWatermark } from '@dawa/licensing';
import type { Kysely } from 'kysely';
import { readStoredLicence } from './licence-gate.js';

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
}

export interface ExportContext {
  deviceId: string;
  nowMs: number;
  /** Result of the app's verification, when known (the app passes `readLicence().status`). */
  verifiedLicenceId?: string | null;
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
  'sales',
  'sale_lines',
  'payments',
  'grns',
  'grn_lines',
  'customer_ledger',
] as const;

/**
 * The full data export: every op (the complete, hash-chained history from which everything can be
 * rebuilt) plus the current tables. Credentials are never exported: user rows omit PIN and
 * password hashes.
 */
export async function buildDataExport(
  db: Kysely<LedgerDatabase>,
  ctx: ExportContext,
): Promise<{ fileName: string; json: string; opCount: number }> {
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
    { meta, ops: ops.map((o) => ({ ...o, payload: JSON.parse(o.payload) as unknown })), tables },
    null,
    1,
  );
  const stamp = meta.exportedAt.slice(0, 10);
  return { fileName: `dawa-data-export-${stamp}.json`, json, opCount: ops.length };
}
