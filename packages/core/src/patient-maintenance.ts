import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import type { CommandBus, CommandContext } from './command-bus.js';
import { exportMetadata, type ExportMetadata } from './data-export.js';
import type { Op } from './ops.js';
import { patientRef } from './patients.js';
import {
  loadPatientContacts,
  openPatientDetails,
  openPatientHistory,
  type PatientDetails,
  type PatientPurchase,
} from './patient-queries.js';
import { openPatientPrescriptions, type StoredPrescription } from './prescription-queries.js';
import { SYSTEM_PRINCIPAL_ID } from './permissions.js';
import { rowToOp } from './projections.js';

type Db = Kysely<LedgerDatabase>;

/**
 * Keeps erased bytes from lingering: after an erasure the write-ahead log is folded into the main
 * file and truncated. With `PRAGMA secure_delete = ON` (always on, `REQUIRED_SQLITE_PRAGMAS`) the
 * freed pages are zeroed, so neither the file nor the log still holds the old rows and payloads.
 * Best effort: a build whose SQLite has no WAL (the browser's rollback journal) just returns.
 */
export async function checkpointAfterErasure(db: Db): Promise<void> {
  try {
    await sql`PRAGMA wal_checkpoint(TRUNCATE)`.execute(db);
  } catch {
    // Not available here: nothing is lingering in a log that does not exist.
  }
}

/** Every patient this ledger has erased, from the ops (the record) and the projection (the state). No personal data. */
export async function readErasedPatientIds(db: Db): Promise<string[]> {
  const ops = await db
    .selectFrom('ops')
    .select('payload')
    .where('type', '=', 'patient.erased')
    .execute();
  const ids = new Set<string>();
  for (const o of ops) {
    const id = (JSON.parse(o.payload) as { patientId?: string }).patientId;
    if (typeof id === 'string') ids.add(id);
  }
  const rows = await db
    .selectFrom('patients')
    .select('id')
    .where('erased_at', 'is not', null)
    .execute();
  for (const r of rows) ids.add(r.id);
  return [...ids].sort();
}

/** Read only erases that pinned the named op. Sync checks the witness against its current licence. */
export async function readPatientScrubWitnesses(
  db: Db,
  opId: string,
): Promise<Op<'patient.erased'>[]> {
  const rows = await db
    .selectFrom('ops')
    .selectAll()
    .where('type', '=', 'patient.erased')
    .where(
      sql<boolean>`EXISTS (
      SELECT 1 FROM json_each(ops.payload, '$.scrubbedOpLinks') WHERE key = ${opId}
    )`,
    )
    .execute();
  return rows.map((row) => rowToOp(row) as Op<'patient.erased'>);
}

/**
 * After a restore: erases again every patient this PC had erased before the backup replaced its
 * database and who is live again in the restored data, as the system principal (a restore is proven
 * by the backup key, ADR-011 section 5). Reads the ids the restore wrote in its own transaction
 * (`pending_erasures`), so an interrupted restore finishes this at the next call. Returns the short
 * references of the patients it erased again (never a name) for the restore screen.
 */
export interface PendingErasureResult {
  /** Short references of the patients erased again. */
  reapplied: string[];
  /** Short references of the ones that could not be erased this time: they stay owed. */
  failed: string[];
}

export async function finishPendingErasures(
  db: Db,
  bus: CommandBus,
  ids: {
    tenantId: string;
    branchId: string;
    deviceId: string;
    nowMs: number;
    /**
     * The pharmacy and branch to erase each patient under, from that patient's own ops (sync:
     * the record may come from another branch's device). Defaults to `tenantId` / `branchId`.
     */
    scopeOf?: (patientId: string) => Promise<{ tenantId: string; branchId: string } | null>;
  },
): Promise<PendingErasureResult> {
  const pending = await db
    .selectFrom('pending_erasures')
    .select('patient_id')
    .orderBy('patient_id')
    .execute();
  const result: PendingErasureResult = { reapplied: [], failed: [] };
  for (const { patient_id } of pending) {
    // One failing id must not stall the others: it stays owed and is reported; the rest go on.
    try {
      const row = await db
        .selectFrom('patients')
        .select('erased_at')
        .where('id', '=', patient_id)
        .executeTakeFirst();
      // Live again after a restore, or erased but holding an edit no erase lists (sync).
      if (row && (row.erased_at === null || (await hasUnlistedUpserts(db, patient_id)))) {
        const scope = (await ids.scopeOf?.(patient_id)) ?? {
          tenantId: ids.tenantId,
          branchId: ids.branchId,
        };
        await bus.dispatch(
          {
            type: 'patient.erased',
            payload: {
              patientId: patient_id,
              erasedAt: new Date(ids.nowMs).toISOString(),
              basis: 'other',
              scrubbedOps: {},
            },
          },
          {
            tenantId: scope.tenantId,
            branchId: scope.branchId,
            deviceId: ids.deviceId,
            actorUserId: SYSTEM_PRINCIPAL_ID,
            nowMs: ids.nowMs,
          },
        );
        result.reapplied.push(patientRef(patient_id));
      }
      await db.deleteFrom('pending_erasures').where('patient_id', '=', patient_id).execute();
    } catch {
      result.failed.push(patientRef(patient_id));
    }
  }
  if (result.reapplied.length > 0) await checkpointAfterErasure(db);
  return result;
}

/** How many erasures a restore left owed (for the lasting warning). */
export async function countOwedErasures(db: Db): Promise<number> {
  const r = await db
    .selectFrom('pending_erasures')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .executeTakeFirst();
  return Number(r?.n ?? 0);
}

/** True when this ledger holds a `patient.upserted` of the patient that no erase lists. */
async function hasUnlistedUpserts(db: Db, patientId: string): Promise<boolean> {
  const erases = await db
    .selectFrom('ops')
    .select('payload')
    .where('type', '=', 'patient.erased')
    .where(sql<boolean>`json_extract(payload, '$.patientId') = ${patientId}`)
    .execute();
  const listed = new Set(
    erases.flatMap((e) =>
      Object.keys(
        (JSON.parse(e.payload) as { scrubbedOps?: Record<string, string> }).scrubbedOps ?? {},
      ),
    ),
  );
  const upserts = await db
    .selectFrom('ops')
    .select('id')
    .where('type', '=', 'patient.upserted')
    .where(sql<boolean>`json_extract(payload, '$.patientId') = ${patientId}`)
    .execute();
  return upserts.some((u) => !listed.has(u.id));
}

export interface PatientRecordExport {
  meta: ExportMetadata;
  patient: PatientDetails;
  contacts: Array<{ channel: string; templateId: string; byUserId: string; at: string }>;
  purchases: PatientPurchase[];
  prescriptions: StoredPrescription[];
}

/**
 * Subject access: everything held about one patient, as one file for the pharmacist to give or print
 * on request (DPPA; `docs/pilot/PATIENT_PRIVACY_NOTICE.md`). Needs `patients.view` and writes one
 * `patient.accessed` op (scope `export`) first, like every opening of this data. The health details,
 * purchases and prescriptions are read through their own recorded openers.
 */
export async function exportPatientRecord(
  bus: CommandBus,
  db: Db,
  ctx: CommandContext,
  patientId: string,
): Promise<PatientRecordExport | null> {
  const nowMs = ctx.nowMs ?? Date.now();
  await bus.dispatch(
    {
      type: 'patient.accessed',
      payload: { patientId, scope: 'export', at: new Date(nowMs).toISOString() },
    },
    ctx,
  );
  // Each opener below records its own access too: the export is the sum of them.
  const patient = await openPatientDetails(bus, db, { ...ctx, nowMs: nowMs + 1 }, patientId);
  if (!patient) return null;
  const purchases = await openPatientHistory(bus, db, { ...ctx, nowMs: nowMs + 2 }, patientId, 200);
  const prescriptions = await openPatientPrescriptions(
    bus,
    db,
    { ...ctx, nowMs: nowMs + 3 },
    patientId,
  );
  const contacts = await loadPatientContacts(db, ctx.actorUserId, patientId);
  const meta = await exportMetadata(db, 'patient-record', patientRef(patientId), {
    deviceId: ctx.deviceId,
    nowMs,
    actorUserId: ctx.actorUserId,
  });
  return { meta, patient, contacts, purchases, prescriptions };
}
