/**
 * One SQL statement on the worker's SQLite connection: what an `execute` request does, shared with
 * the in-worker replay (worker-replay.ts) so both run statements exactly the same way.
 */
import type { Database } from '@sqlite.org/sqlite-wasm';

export interface WorkerStatementResult {
  rows: Record<string, unknown>[];
  numAffectedRows: number;
  insertId: number | null;
}

export function runStatement(
  db: Database,
  sql: string,
  parameters: readonly unknown[],
): WorkerStatementResult {
  const trimmed = sql.trimStart().toUpperCase();
  const returnsRows =
    trimmed.startsWith('SELECT') ||
    trimmed.startsWith('PRAGMA') ||
    trimmed.startsWith('WITH') ||
    /\bRETURNING\b/i.test(sql);

  const bind = parameters.length > 0 ? [...parameters] : undefined;
  if (returnsRows) {
    const rows = db.exec({
      sql,
      bind: bind as never,
      rowMode: 'object',
      returnValue: 'resultRows',
    }) as Record<string, unknown>[];
    return { rows, numAffectedRows: 0, insertId: null };
  }

  db.exec({
    sql,
    bind: bind as never,
  });
  // No `insertId`: the ledger's ids are TEXT, nothing reads a rowid, and asking SQLite for it took
  // a second statement after every INSERT (review R1-P8).
  return { rows: [], numAffectedRows: db.changes(), insertId: null };
}
