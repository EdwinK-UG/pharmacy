import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { D1Like, D1StatementLike } from './usage-db.js';

/**
 * A stand-in for a D1 binding in tests: a real SQLite database in memory (Node's own), with the
 * same answers and the same batch rule as D1 (a batch is one transaction: one failing statement
 * undoes all of it). Every call waits a turn of the event loop first, as D1 calls do, so reads
 * started together really do overlap.
 */
export function sqliteD1(): D1Like & { sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const statement = (sql: string, values: unknown[] = []): D1StatementLike & { exec(): void } => ({
    bind: (...v: unknown[]) => statement(sql, v),
    exec: () => {
      sqlite.prepare(sql).run(...(values as SQLInputValue[]));
    },
    run: async () => {
      await turn();
      sqlite.prepare(sql).run(...(values as SQLInputValue[]));
      return { success: true };
    },
    all: async <T>() => {
      await turn();
      return { results: sqlite.prepare(sql).all(...(values as SQLInputValue[])) as T[] };
    },
  });
  return {
    sqlite,
    prepare: (sql) => statement(sql),
    batch: async (statements) => {
      await turn();
      sqlite.exec('BEGIN');
      try {
        for (const s of statements) (s as ReturnType<typeof statement>).exec();
        sqlite.exec('COMMIT');
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
      return statements.map(() => ({ success: true }));
    },
  };
}

/** The pages counted under keys that start with `prefix`. */
export function countsStartingWith(db: { sqlite: DatabaseSync }, prefix: string): number[] {
  return (
    db.sqlite
      .prepare('SELECT pages FROM free_reader_usage WHERE key LIKE ?1 ORDER BY key')
      .all(`${prefix}%`) as { pages: number }[]
  ).map((r) => Number(r.pages));
}
