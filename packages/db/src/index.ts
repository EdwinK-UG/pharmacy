export type DbDialectKind = 'sqlite-wasm-opfs' | 'tauri-sqlite';

export const REQUIRED_SQLITE_PRAGMAS = [
  'PRAGMA journal_mode = WAL;',
  'PRAGMA synchronous = FULL;',
  'PRAGMA foreign_keys = ON;',
] as const;
