import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  REQUIRED_SQLITE_PRAGMAS,
  type DbDialectKind,
  type SqliteExecutor,
  type SqlitePragmaStatus,
  type SqliteQueryResult,
} from './executor.js';

/**
 * Node 22 built-in SQLite executor for fast unit tests against the exact Kysely dialect.
 */
export class NodeSqliteExecutor implements SqliteExecutor {
  readonly dialectKind: DbDialectKind = 'node-sqlite';
  private readonly db: DatabaseSync;

  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    for (const pragma of REQUIRED_SQLITE_PRAGMAS) {
      this.db.exec(pragma);
    }
  }

  async execute<R = Record<string, unknown>>(
    sql: string,
    parameters: readonly unknown[] = [],
  ): Promise<SqliteQueryResult<R>> {
    const stmt = this.db.prepare(sql);
    const bound = parameters as SQLInputValue[];
    const trimmed = sql.trimStart().toUpperCase();
    const returnsRows =
      trimmed.startsWith('SELECT') ||
      trimmed.startsWith('PRAGMA') ||
      trimmed.startsWith('WITH') ||
      // Query plans, so a test can prove a query uses its index.
      trimmed.startsWith('EXPLAIN') ||
      /\bRETURNING\b/i.test(sql);

    if (returnsRows) {
      const rows = stmt.all(...bound) as R[];
      return { rows };
    }

    const res = stmt.run(...bound);
    return {
      rows: [],
      numAffectedRows: BigInt(res.changes),
      insertId: BigInt(res.lastInsertRowid),
    };
  }

  async beginTransaction(): Promise<void> {
    this.db.exec('BEGIN IMMEDIATE');
  }

  async commitTransaction(): Promise<void> {
    this.db.exec('COMMIT');
  }

  async rollbackTransaction(): Promise<void> {
    this.db.exec('ROLLBACK');
  }

  async getPragmaStatus(): Promise<SqlitePragmaStatus> {
    const jm = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    const sync = this.db.prepare('PRAGMA synchronous').get() as { synchronous: number };
    const fk = this.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
    return {
      vfs: 'node:sqlite',
      journalMode: String(jm.journal_mode).toLowerCase(),
      synchronous: Number(sync.synchronous),
      foreignKeys: Number(fk.foreign_keys),
    };
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
