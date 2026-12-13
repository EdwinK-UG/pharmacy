import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely, type Transaction } from 'kysely';
import { PROJECTION_TABLES, replayProjections, type ReplayRunner } from './projections.js';

/** One table whose rows differ from what its ops give. */
export interface ProjectionDifference {
  table: (typeof PROJECTION_TABLES)[number];
  /** Rows the ops give that the table does not have. */
  missingRows: number;
  /** Rows in the table that the ops do not give (added or changed). */
  unexplainedRows: number;
}

export interface ReplayCheckReport {
  valid: boolean;
  replayedOps: number;
  differences: ProjectionDifference[];
}

const COPY_PREFIX = 'dawa_replay_check_';

/** Thrown to roll the check's transaction back: the replay never touches the live tables. */
class RollBack extends Error {}

const ident = (name: string): string => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unexpected table name: ${name}`);
  return `"${name}"`;
};

async function countExcept(
  trx: Transaction<LedgerDatabase>,
  a: string,
  b: string,
): Promise<number> {
  const r = await sql<{ n: number }>`${sql.raw(
    `SELECT COUNT(*) AS n FROM (SELECT * FROM ${a} EXCEPT SELECT * FROM ${b})`,
  )}`.execute(trx);
  return Number(r.rows[0]?.n ?? 0);
}

async function countRows(trx: Transaction<LedgerDatabase>, t: string): Promise<number> {
  const r = await sql<{ n: number }>`${sql.raw(`SELECT COUNT(*) AS n FROM ${t}`)}`.execute(trx);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * The full check: replays every op from the start, inside a transaction that is always rolled
 * back, and compares each table built from ops with the table as it is.
 * Slow on a big ledger (a whole replay); the till's tables are never changed by it.
 */
export async function checkProjectionsAgainstOps(
  db: Kysely<LedgerDatabase>,
  options: {
    onProgress?: (done: number, total: number) => void;
    /** Replays where the database lives (the PWA's SQLite worker); see `ReplayRunner`. */
    runner?: ReplayRunner | null;
  } = {},
): Promise<ReplayCheckReport> {
  let report: ReplayCheckReport | null = null;
  try {
    await db.transaction().execute(async (trx) => {
      for (const t of PROJECTION_TABLES) {
        await sql
          .raw(`CREATE TEMP TABLE ${ident(COPY_PREFIX + t)} AS SELECT * FROM ${ident(t)}`)
          .execute(trx);
      }
      const progress = options.onProgress ? { onProgress: options.onProgress } : {};
      const replayedOps = options.runner
        ? await options.runner({ fromCheckpoint: false, ...progress })
        : await replayProjections(trx, progress);

      const differences: ProjectionDifference[] = [];
      for (const t of PROJECTION_TABLES) {
        const live = ident(COPY_PREFIX + t);
        const fromOps = ident(t);
        let missingRows = await countExcept(trx, fromOps, live);
        let unexplainedRows = await countExcept(trx, live, fromOps);
        // EXCEPT compares sets: a copied row (same values twice) shows only in the row counts.
        if (missingRows === 0 && unexplainedRows === 0) {
          const extra = (await countRows(trx, live)) - (await countRows(trx, fromOps));
          if (extra > 0) unexplainedRows = extra;
          if (extra < 0) missingRows = -extra;
        }
        if (missingRows > 0 || unexplainedRows > 0) {
          differences.push({ table: t, missingRows, unexplainedRows });
        }
      }
      for (const t of PROJECTION_TABLES) {
        await sql.raw(`DROP TABLE ${ident(COPY_PREFIX + t)}`).execute(trx);
      }
      report = { valid: differences.length === 0, replayedOps, differences };
      throw new RollBack();
    });
  } catch (err) {
    if (!(err instanceof RollBack)) throw err;
  }
  if (!report) throw new Error('The full check did not finish.');
  return report;
}
