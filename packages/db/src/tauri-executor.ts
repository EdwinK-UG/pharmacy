import type {
  DbDialectKind,
  SqliteExecutor,
  SqlitePragmaStatus,
  SqliteQueryResult,
} from './executor.js';

export type TauriInvokeFn = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

interface TauriExecuteResponse<R> {
  rows: R[];
  numAffectedRows: number;
  insertId: number | null;
}

/**
 * Tauri desktop SQLite executor calling native rusqlite commands over Tauri IPC.
 * Shares the exact Kysely dialect and migrations with the PWA SQLite-WASM worker.
 */
export class TauriSqliteExecutor implements SqliteExecutor {
  readonly dialectKind: DbDialectKind = 'tauri-sqlite';

  constructor(private readonly invoke: TauriInvokeFn) {}

  async open(dbName = 'dawa.sqlite3'): Promise<SqlitePragmaStatus> {
    return this.invoke<SqlitePragmaStatus>('db_open', { dbName });
  }

  async execute<R = Record<string, unknown>>(
    sql: string,
    parameters: readonly unknown[] = [],
  ): Promise<SqliteQueryResult<R>> {
    const res = await this.invoke<TauriExecuteResponse<R>>('db_execute', {
      sql,
      params: [...parameters],
    });
    const out: SqliteQueryResult<R> = {
      rows: res.rows,
      numAffectedRows: BigInt(res.numAffectedRows),
    };
    if (res.insertId !== null) {
      out.insertId = BigInt(res.insertId);
    }
    return out;
  }

  async beginTransaction(): Promise<void> {
    await this.invoke('db_begin');
  }

  async commitTransaction(): Promise<void> {
    await this.invoke('db_commit');
  }

  async rollbackTransaction(): Promise<void> {
    await this.invoke('db_rollback');
  }

  async getPragmaStatus(): Promise<SqlitePragmaStatus> {
    return this.invoke<SqlitePragmaStatus>('db_pragma_status');
  }

  async close(): Promise<void> {
    await this.invoke('db_close');
  }
}
