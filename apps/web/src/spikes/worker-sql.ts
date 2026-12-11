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
  const numAffectedRows = db.changes();
  const insertId = trimmed.startsWith('INSERT')
    ? Number(db.selectValue('SELECT last_insert_rowid()'))
    : null;
  return { rows: [], numAffectedRows, insertId };
}
