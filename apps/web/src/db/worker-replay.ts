/**
 * The projection replay, run inside the SQLite worker where the database lives (R1-P2 (d)). Loaded
 * on demand (a dynamic import), so the worker's start-up is not slowed by core's code.
 *
 * The main thread has already opened the transaction on this same connection (its `begin`
 * request); this runs core's own `replayProjections` through a Kysely whose statements go straight
 * to the connection, so a replay is one message instead of hundreds of thousands of round trips.
 * Same code, same canonical order, same result; if it throws, the caller's transaction rolls back.
 */
import { replayProjections } from '@dawa/core';
import {
  createDawaDb,
  type LedgerDatabase,
  type SqliteExecutor,
  type SqlitePragmaStatus,
  type SqliteQueryResult,
} from '@dawa/db';
import type { Database } from '@sqlite.org/sqlite-wasm';
import { runStatement } from './worker-sql.js';

/** Statements on the worker's connection, inside the transaction the main thread holds open. */
class InWorkerExecutor implements SqliteExecutor {
  readonly dialectKind = 'sqlite-wasm-opfs' as const;
  constructor(private readonly db: Database) {}

  execute<R = Record<string, unknown>>(
    sql: string,
    parameters: readonly unknown[] = [],
  ): Promise<SqliteQueryResult<R>> {
    const res = runStatement(this.db, sql, parameters);
    const out: SqliteQueryResult<R> = {
      rows: res.rows as R[],
      numAffectedRows: BigInt(res.numAffectedRows),
    };
    if (res.insertId !== null) out.insertId = BigInt(res.insertId);
    return Promise.resolve(out);
  }

  // The replay never begins, commits or rolls back: the main thread's transaction does.
  beginTransaction(): Promise<void> {
    return Promise.reject(new Error('The in-worker replay runs inside the caller’s transaction'));
  }
  commitTransaction(): Promise<void> {
    return this.beginTransaction();
  }
  rollbackTransaction(): Promise<void> {
    return this.beginTransaction();
  }
  getPragmaStatus(): Promise<SqlitePragmaStatus> {
    return Promise.reject(new Error('Not available inside the replay'));
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

// The web app does not depend on kysely directly: take the types from the functions that use them.
type InWorkerDb = ReturnType<typeof createDawaDb<LedgerDatabase>>;
type ReplayTarget = Parameters<typeof replayProjections>[0];

const kyselyFor = new WeakMap<Database, InWorkerDb>();

export function replayInWorker(
  db: Database,
  fromCheckpoint: boolean,
  onProgress: (done: number, total: number) => void,
): Promise<number> {
  let kysely = kyselyFor.get(db);
  if (!kysely) {
    kysely = createDawaDb<LedgerDatabase>(new InWorkerExecutor(db));
    kyselyFor.set(db, kysely);
  }
  // A Kysely on the open transaction's connection: replayProjections only runs statements on it.
  return replayProjections(kysely as unknown as ReplayTarget, {
    fromCheckpoint,
    onProgress,
  });
}
