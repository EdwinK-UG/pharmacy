import {
  rebuildProjections,
  SYSTEM_PRINCIPAL_ID,
  verifyLedgerIntegrity,
  verifyOpChain,
  type CommandBus,
  type LedgerIntegrityReport,
} from '@dawa/core';
import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import { RestoreVerificationError } from './errors.js';
import {
  dumpDatabase,
  listTables,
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
export async function replaceDatabase(db: Runner, snap: ParsedSnapshot): Promise<ReplaceSummary> {
  const { meta } = snap;
  const redacted = new Set(meta.redactedOpIds);
  let summary!: Omit<ReplaceSummary, 'integrity'> & { integrity: LedgerIntegrityReport | null };

  await db.transaction().execute(async (trx) => {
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
      if (keepCols.length === 0 || data.rows.length === 0) continue;
      const perStmt = Math.max(1, Math.floor(MAX_VARS_PER_INSERT / keepCols.length));
      for (let i = 0; i < data.rows.length; i += perStmt) {
        const chunk = data.rows.slice(i, i + perStmt);
        const values = sql.join(
          chunk.map((row) => sql`(${sql.join(keepIdx.map((k) => sql.val(row[k] ?? null)))})`),
        );
        await sql`INSERT INTO ${sql.table(name)} (${sql.join(
          keepCols.map((c) => sql.ref(c)),
        )}) VALUES ${values}`.execute(trx);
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
      const chain = await verifyOpChain(trx, { linkOnlyOpIds: redacted });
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
      integrity = await verifyLedgerIntegrity(trx, { linkOnlyOpIds: redacted });
      if (!integrity.valid) {
        throw new RestoreVerificationError(
          `The backup failed its integrity check (${describeIntegrity(integrity)}). Nothing was changed`,
        );
      }
    }
    summary = { rowsRestored, schemaChanged, droppedTables, droppedColumns, integrity };
  });

  if (summary.schemaChanged) {
    // An older backup: the ops are intact and verified below; projections are re-derived.
    await rebuildProjections(db);
    const integrity = await verifyLedgerIntegrity(db, { linkOnlyOpIds: redacted });
    if (!integrity.valid) {
      throw new RestoreVerificationError(
        `The restored ledger failed its integrity check (${describeIntegrity(integrity)})`,
      );
    }
    summary.integrity = integrity;
  }
  return summary as ReplaceSummary;
}

export interface RestoreRecordInput {
  restoreId: string;
  meta: SnapshotMeta;
  destination: 'file' | 'gdrive';
  keyCheck: string;
  /** Redacted ids from the snapshot and from any op segments applied after it. */
  redactedOpIds: readonly string[];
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
  const opCount = await countOps(db);
  await bus.dispatch(
    {
      type: 'ledger.restored',
      payload: {
        restoreId: input.restoreId,
        restoredAt: new Date(input.nowMs).toISOString(),
        source: {
          backupId: meta.backupId,
          destination: input.destination,
          createdAt: meta.createdAt,
          deviceId: meta.deviceId,
        },
        contentDigest: meta.contentDigest as `sha256:${string}`,
        opCount,
        keyCheck: input.keyCheck,
        redactedOpIds: [...new Set(input.redactedOpIds)],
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

async function countOps(db: Runner): Promise<number> {
  const row = await db
    .selectFrom('ops')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}
