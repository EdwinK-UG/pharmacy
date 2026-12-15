import {
  dropCheckpoint,
  finishPendingErasures,
  rebuildProjections,
  type ReplayRunner,
  SYSTEM_PRINCIPAL_ID,
  verifyLedgerIntegrity,
  verifyOpChain,
  type CommandBus,
  type LedgerIntegrityReport,
} from '@dawa/core';
import type { LedgerDatabase } from '@dawa/db';
import { CompiledQuery, sql, type Kysely, type Transaction } from 'kysely';
import type { BackupKeyring } from './container.js';
import { RestoreVerificationError } from './errors.js';
import {
  dumpDatabase,
  listTables,
  quoteIdent,
  schemaFingerprintOf,
  type ParsedSnapshot,
  type SnapshotMeta,
} from './snapshot.js';

type Runner = Kysely<LedgerDatabase>;

/** Stay well below SQLite's variable limit (32,766 in every build we ship). */
const MAX_VARS_PER_INSERT = 20_000;

export interface ReplaceSummary {
  rowsRestored: number;
  /** The backup came from a different schema (an older app): projections were rebuilt from ops. */
  schemaChanged: boolean;
  droppedTables: string[];
  droppedColumns: string[];
  integrity: LedgerIntegrityReport;
}

function describeIntegrity(r: LedgerIntegrityReport): string {
  const parts: string[] = [];
  if (r.hashChainErrors.length > 0) {
    const e = r.hashChainErrors[0];
    parts.push(
      `${String(r.hashChainErrors.length)} ledger chain error(s), first: ${e?.reason ?? '?'} at ${e?.opId ?? '?'}`,
    );
  }
  if (r.stockMismatches.length > 0) {
    parts.push(`${String(r.stockMismatches.length)} stock level(s) disagree with the movements`);
  }
  return parts.join('; ');
}

/**
 * Replaces the WHOLE database with the snapshot, atomically. All rows of every table go in one
 * transaction; before it commits the new content is read back and checked (digest equal to the
 * manifest's, hash chain and stock integrity valid). Any failure rolls the transaction back, so
 * the database is either exactly as it was or exactly the backup, never half of each. Nothing
 * goes through the command bus: that is the point of a restore, and `ledger.restored` is appended
 * (through the bus) only after this succeeded.
 *
 * A backup from an older schema is loaded table by table (columns it lacks take their defaults),
 * and the projections are then rebuilt from the ops, which are the source of truth.
 */
export async function replaceDatabase(
  db: Runner,
  snap: ParsedSnapshot,
  /**
   * What makes the restore durable: written in the SAME transaction as the replacement (after the
   * verification), so a power cut can never leave a restored database with no record of the
   * restore (which would lock everyone out and fail the integrity check). The `ledger.restored`
   * op is appended afterwards and fills the same rows idempotently.
   */
  record?: RestoreStamp,
  options: {
    /** Replays where the database lives (the PWA's SQLite worker, R1-P2 (d)); see `ReplayRunner`. */
    replayRunner?: ReplayRunner | null;
  } = {},
): Promise<ReplaceSummary> {
  const { meta } = snap;
  const redacted = new Map(Object.entries(meta.redactedOps));
  const stamp = async (trx: Transaction<LedgerDatabase>) => {
    // Sync positions describe the ledger that was replaced, not this one (it may be behind what the
    // relay holds, even of this device's own chain): sync starts over, which is idempotent
    // (ADR-025 §7). Written after the backup's digest was checked, in the same transaction.
    await trx.deleteFrom('sync_state').execute();
    // A projection checkpoint of the replaced ledger must never be a starting point here.
    await dropCheckpoint(trx);
    if (record) await writeRestoreRows(trx, snap.meta, record);
  };
  let summary!: Omit<ReplaceSummary, 'integrity'> & { integrity: LedgerIntegrityReport | null };

  await db.transaction().execute(async (trx) => {
    // First of all: stop and clear the projection checkpoint's journal, so the rows about to be
    // deleted (the replaced ledger's patients among them) are never copied into it (ADR-025 §7).
    await dropCheckpoint(trx);
    const current = await listTables(trx);
    const currentByName = new Map(current.map((t) => [t.name, t]));
    for (const t of current) {
      await sql`DELETE FROM ${sql.table(t.name)}`.execute(trx);
    }
    const droppedTables: string[] = [];
    const droppedColumns: string[] = [];
    let rowsRestored = 0;
    for (const [name, data] of snap.tables) {
      const target = currentByName.get(name);
      if (!target) {
        droppedTables.push(name);
        continue;
      }
      const keepIdx: number[] = [];
      const keepCols: string[] = [];
      data.columns.forEach((c, i) => {
        if (target.columns.includes(c)) {
          keepIdx.push(i);
          keepCols.push(c);
        } else {
          droppedColumns.push(`${name}.${c}`);
        }
      });
      if (keepCols.length === 0 || data.rowCount === 0) continue;
      const perStmt = Math.max(1, Math.floor(MAX_VARS_PER_INSERT / keepCols.length));
      // Plain SQL text and one flat list of values per statement: a query-builder node per value
      // made about 6 bytes of short-lived objects for every byte restored.
      const head = `INSERT INTO ${quoteIdent(name)} (${keepCols.map(quoteIdent).join(', ')}) VALUES `;
      const tuple = `(${keepCols.map(() => '?').join(', ')})`;
      for (const chunk of data.chunks(perStmt)) {
        const params: unknown[] = [];
        for (const row of chunk) for (const k of keepIdx) params.push(row[k] ?? null);
        await trx.executeQuery(
          CompiledQuery.raw(head + new Array<string>(chunk.length).fill(tuple).join(', '), params),
        );
        rowsRestored += chunk.length;
      }
    }

    const after = await listTables(trx);
    // Different schema in either direction: the backup has what this app lacks, or lacks what it has.
    const lacking = after.some((t) => {
      const data = snap.tables.get(t.name);
      return !data || t.columns.some((c) => !data.columns.includes(c));
    });
    const schemaChanged =
      meta.schemaFingerprint !== schemaFingerprintOf(after) ||
      lacking ||
      droppedTables.length > 0 ||
      droppedColumns.length > 0;
    let integrity: LedgerIntegrityReport | null = null;
    if (schemaChanged) {
      // The projections cannot be checked yet (they are rebuilt after commit), but the ledger
      // itself can: a tampered or broken chain is refused before anything is committed.
      // The backup's own device: its ops are never accepted as waiting for an erase (ADR-025 §2).
      const chain = await verifyOpChain(trx, {
        linkOnlyOps: redacted,
        localDeviceId: meta.deviceId,
      });
      if (!chain.valid) {
        throw new RestoreVerificationError(
          `The backup failed its integrity check (${String(chain.errors.length)} ledger chain error(s), first: ${chain.errors[0]?.reason ?? '?'}). Nothing was changed`,
        );
      }
    } else {
      const digest = (await dumpDatabase(trx, { keepLines: false })).contentDigest;
      if (digest !== meta.contentDigest) {
        throw new RestoreVerificationError(
          'The restored data does not match the backup (checksum differs). Nothing was changed',
        );
      }
      integrity = await verifyLedgerIntegrity(trx, {
        linkOnlyOps: redacted,
        allowUnfinishedRestore: true,
        allowPendingScrubs: true,
        localDeviceId: meta.deviceId,
      });
      if (!integrity.valid) {
        throw new RestoreVerificationError(
          `The backup failed its integrity check (${describeIntegrity(integrity)}). Nothing was changed`,
        );
      }
    }
    await stamp(trx);
    summary = { rowsRestored, schemaChanged, droppedTables, droppedColumns, integrity };
  });

  if (summary.schemaChanged) {
    // An older backup: the ops are intact and verified below; projections are re-derived.
    // The rebuild empties the restore rows (they are projections of an op that is not appended yet):
    // write them again inside the rebuild's own transaction.
    await rebuildProjections(db, stamp, { runner: options.replayRunner ?? null });
    const integrity = await verifyLedgerIntegrity(db, {
      linkOnlyOps: redacted,
      allowUnfinishedRestore: true,
      allowPendingScrubs: true,
      localDeviceId: meta.deviceId,
    });
    if (!integrity.valid) {
      throw new RestoreVerificationError(
        `The restored ledger failed its integrity check (${describeIntegrity(integrity)})`,
      );
    }
    summary.integrity = integrity;
  }
  return summary as ReplaceSummary;
}

export interface RestoreStamp {
  restoreId: string;
  restoredAtMs: number;
  destination: 'file' | 'gdrive';
  keyCheck: string;
  keyring: BackupKeyring;
  /**
   * Patients this PC had erased before the backup replaced its data (ids only, no personal data).
   * Written with the restore record, in the same transaction, so a power cut cannot lose them; the
   * restore then erases them again (ADR-024 section 6).
   */
  carriedErasures?: readonly string[];
}

/**
 * Writes the restore's own record rows (also after a projection rebuild, which empties them).
 * `extraRedacted` adds the credential ops of op segments applied after the snapshot.
 */
export async function writeRestoreRows(
  trx: Transaction<LedgerDatabase>,
  meta: SnapshotMeta,
  r: RestoreStamp,
  extraRedacted: Readonly<Record<string, string>> = {},
): Promise<void> {
  const opCount = await countOps(trx);
  await trx
    .insertInto('ledger_restores')
    .values({
      restore_id: r.restoreId,
      restored_at: new Date(r.restoredAtMs).toISOString(),
      source_backup_id: meta.backupId,
      source_destination: r.destination,
      source_created_at: meta.createdAt,
      source_device_id: meta.deviceId,
      content_digest: meta.contentDigest,
      key_check: r.keyCheck,
      keyring_json: JSON.stringify(r.keyring),
      op_count: opCount,
    })
    .onConflict((oc) => oc.column('restore_id').doNothing())
    .execute();
  for (const patientId of r.carriedErasures ?? []) {
    await trx
      .insertInto('pending_erasures')
      .values({ patient_id: patientId, restore_id: r.restoreId })
      .onConflict((oc) => oc.column('patient_id').doNothing())
      .execute();
  }
  for (const [opId, digest] of Object.entries({ ...meta.redactedOps, ...extraRedacted })) {
    await trx
      .insertInto('redacted_ops')
      .values({ op_id: opId, restore_id: r.restoreId, payload_digest: digest })
      .onConflict((oc) => oc.column('op_id').doNothing())
      .execute();
    await keepRestoredOpHere(trx, opId, r.restoreId, digest);
  }
}

/**
 * Notes on this device alone that it holds `opId` with a placeholder payload of `digest` (ADR-035).
 * Its signature check accepts that op on that ground, and nowhere else: the note is not an op, so
 * no other device's restore record can add to it, and a rebuild does not empty it.
 */
export async function keepRestoredOpHere(
  trx: Transaction<LedgerDatabase>,
  opId: string,
  restoreId: string,
  digest: string,
): Promise<void> {
  await trx
    .insertInto('local_restored_ops')
    .values({ op_id: opId, restore_id: restoreId, payload_digest: digest })
    .onConflict((oc) =>
      oc.column('op_id').doUpdateSet({ restore_id: restoreId, payload_digest: digest }),
    )
    .execute();
}

export interface RestoreRecordInput {
  restoreId: string;
  meta: SnapshotMeta;
  destination: 'file' | 'gdrive';
  keyCheck: string;
  keyring: BackupKeyring;
  /** Redacted ops from the snapshot and from any op segments applied after it. */
  redactedOps: Readonly<Record<string, string>>;
  tenantId: string;
  branchId: string;
  deviceId: string;
  nowMs: number;
}

/**
 * Appends the `ledger.restored` op through the command bus (hash-chained, on THIS device's own
 * chain) as the last step of a restore. It is allowed for the system principal because a restore
 * is proven by the backup key, not by a sign-in (ADR-011 §5).
 */
export async function recordRestore(
  db: Runner,
  bus: CommandBus,
  input: RestoreRecordInput,
): Promise<void> {
  const { meta } = input;
  // The rows written with the replacement are the record; the op repeats them exactly, so a
  // rebuild from the ops reproduces the same rows.
  const row = await db
    .selectFrom('ledger_restores')
    .select(['op_count', 'restored_at'])
    .where('restore_id', '=', input.restoreId)
    .executeTakeFirst();
  const opCount = row?.op_count ?? (await countOps(db));
  await bus.dispatch(
    {
      type: 'ledger.restored',
      payload: {
        restoreId: input.restoreId,
        restoredAt: row?.restored_at ?? new Date(input.nowMs).toISOString(),
        source: {
          backupId: meta.backupId,
          destination: input.destination,
          createdAt: meta.createdAt,
          deviceId: meta.deviceId,
        },
        contentDigest: meta.contentDigest as `sha256:${string}`,
        opCount,
        keyCheck: input.keyCheck,
        keyring: input.keyring as never,
        redactedOps: { ...input.redactedOps },
      },
    },
    {
      tenantId: input.tenantId,
      branchId: input.branchId,
      deviceId: input.deviceId,
      actorUserId: SYSTEM_PRINCIPAL_ID,
      nowMs: input.nowMs,
    },
  );
}

/**
 * Finishes a restore that was interrupted after the database was replaced but before the
 * `ledger.restored` op was appended (power cut, closed tab, network stall on Drive segments):
 * the restore rows are already there, so only the op is missing. Idempotent; call it at the start
 * of the owner-credentials step. Returns how many records it repaired.
 */
export async function repairRestoreRecords(
  db: Runner,
  bus: CommandBus,
  ids: { tenantId: string; branchId: string; deviceId: string; nowMs: number },
): Promise<number> {
  const restores = await db.selectFrom('ledger_restores').selectAll().execute();
  if (restores.length === 0) return 0;
  const existing = await db
    .selectFrom('ops')
    .select('payload')
    .where('type', '=', 'ledger.restored')
    .execute();
  const have = new Set(
    existing.map((o) => (JSON.parse(o.payload) as { restoreId: string }).restoreId),
  );
  let repaired = 0;
  for (const r of restores) {
    if (have.has(r.restore_id)) continue;
    const redacted = await db
      .selectFrom('redacted_ops')
      .select(['op_id', 'payload_digest'])
      .where('restore_id', '=', r.restore_id)
      .execute();
    await bus.dispatch(
      {
        type: 'ledger.restored',
        payload: {
          restoreId: r.restore_id,
          restoredAt: r.restored_at,
          source: {
            backupId: r.source_backup_id,
            destination: r.source_destination as 'file' | 'gdrive',
            createdAt: r.source_created_at,
            deviceId: r.source_device_id,
          },
          contentDigest: r.content_digest as `sha256:${string}`,
          opCount: r.op_count,
          keyCheck: r.key_check,
          keyring: JSON.parse(r.keyring_json) as never,
          redactedOps: Object.fromEntries(redacted.map((x) => [x.op_id, x.payload_digest])),
        },
      },
      {
        tenantId: ids.tenantId,
        branchId: ids.branchId,
        deviceId: ids.deviceId,
        actorUserId: SYSTEM_PRINCIPAL_ID,
        nowMs: ids.nowMs + repaired,
      },
    );
    repaired += 1;
  }
  // An interrupted restore also leaves its carried erasures to apply.
  // Failures do not throw (they stay owed in `pending_erasures`, are retried at every start and show a
  // lasting warning), so a failing erasure never blocks the owner's sign-in.
  await finishPendingErasures(db, bus, ids);
  return repaired;
}

async function countOps(db: Kysely<LedgerDatabase>): Promise<number> {
  const row = await db
    .selectFrom('ops')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}
