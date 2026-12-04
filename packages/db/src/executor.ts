export type DbDialectKind = 'sqlite-wasm-opfs' | 'tauri-sqlite' | 'node-sqlite';

export const REQUIRED_SQLITE_PRAGMAS = [
  'PRAGMA journal_mode = WAL;',
  'PRAGMA synchronous = FULL;',
  'PRAGMA foreign_keys = ON;',
  // Deleted and overwritten content is zeroed, not left in free pages: an erased patient's old
  // rows and scrubbed op payloads must not be recoverable from a copy of the file (ADR-024 section 6).
  'PRAGMA secure_delete = ON;',
] as const;

export interface SqliteQueryResult<R = Record<string, unknown>> {
  rows: R[];
  numAffectedRows?: bigint;
  insertId?: bigint;
}

export interface SqlitePragmaStatus {
  vfs: string;
  journalMode: string;
  synchronous: number;
  foreignKeys: number;
  /** Result of navigator.storage.persist() in browser OPFS mode; null/undefined on native SQLite. */
  storagePersisted?: boolean | null;
}

/**
 * Minimal single-connection SQLite execution interface implemented by:
 * - SqliteWasmWorkerExecutor (PWA: OPFS SAH-pool VFS in a Web Worker)
 * - TauriSqliteExecutor (Desktop: native rusqlite over Tauri IPC)
 * - NodeSqliteExecutor (Tests: Node 22 built-in node:sqlite)
 */
export interface SqliteExecutor {
  readonly dialectKind: DbDialectKind;
  execute<R = Record<string, unknown>>(
    sql: string,
    parameters?: readonly unknown[],
  ): Promise<SqliteQueryResult<R>>;
  beginTransaction(): Promise<void>;
  commitTransaction(): Promise<void>;
  rollbackTransaction(): Promise<void>;
  getPragmaStatus(): Promise<SqlitePragmaStatus>;
  close(): Promise<void>;
}
