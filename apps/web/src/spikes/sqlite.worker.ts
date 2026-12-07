import {
  REQUIRED_SQLITE_PRAGMAS,
  type SqlitePragmaStatus,
  type WorkerRequest,
  type WorkerResponse,
} from '@dawa/db';
import sqlite3InitModule, { type Database, type Sqlite3Static } from '@sqlite.org/sqlite-wasm';

let sqlite3Promise: Promise<Sqlite3Static> | null = null;
let db: Database | null = null;
let activePoolUtil:
  | (Awaited<ReturnType<Sqlite3Static['installOpfsSAHPoolVfs']>> & {
      pauseVFS?: () => void;
      unpauseVFS?: () => Promise<void>;
    })
  | null = null;
let poolPaused = false;
let activeVfs = 'unknown';

async function getSqlite3(): Promise<Sqlite3Static> {
  if (!sqlite3Promise) {
    sqlite3Promise = sqlite3InitModule();
  }
  return sqlite3Promise;
}

function readPragmas(database: Database): SqlitePragmaStatus {
  const journalMode = String(database.selectValue('PRAGMA journal_mode') ?? '').toLowerCase();
  const synchronous = Number(database.selectValue('PRAGMA synchronous') ?? -1);
  const foreignKeys = Number(database.selectValue('PRAGMA foreign_keys') ?? -1);
  return {
    vfs: activeVfs,
    journalMode,
    synchronous,
    foreignKeys,
  };
}

async function handleRequest(req: WorkerRequest): Promise<unknown> {
  switch (req.kind) {
    case 'open': {
      const sqlite3 = await getSqlite3();
      if (db) {
        db.close();
        db = null;
      }

      if (req.dbName === ':memory:') {
        db = new sqlite3.oo1.DB(':memory:', 'ct');
        activeVfs = 'memory';
      } else if (typeof sqlite3.installOpfsSAHPoolVfs === 'function') {
        if (!activePoolUtil) {
          activePoolUtil = await sqlite3.installOpfsSAHPoolVfs({
            name: 'dawa-opfs-sahpool',
            initialCapacity: 6,
            clearOnInit: false,
          });
          poolPaused = false;
        } else if (poolPaused && typeof activePoolUtil.unpauseVFS === 'function') {
          await activePoolUtil.unpauseVFS();
          poolPaused = false;
        }
        db = new activePoolUtil.OpfsSAHPoolDb(req.dbName);
        activeVfs = 'opfs-sahpool';
      } else {
        db = new sqlite3.oo1.DB(':memory:', 'ct');
        activeVfs = 'memory-fallback';
      }

      for (const pragma of REQUIRED_SQLITE_PRAGMAS) {
        db.exec(pragma);
      }
      return readPragmas(db);
    }

    case 'execute': {
      if (!db) throw new Error('Database not open');
      const trimmed = req.sql.trimStart().toUpperCase();
      const returnsRows =
        trimmed.startsWith('SELECT') ||
        trimmed.startsWith('PRAGMA') ||
        trimmed.startsWith('WITH') ||
        /\bRETURNING\b/i.test(req.sql);

      const bind = req.parameters.length > 0 ? [...req.parameters] : undefined;
      if (returnsRows) {
        const rows = db.exec({
          sql: req.sql,
          bind: bind as never,
          rowMode: 'object',
          returnValue: 'resultRows',
        });
        return { rows, numAffectedRows: 0, insertId: null };
      }

      db.exec({
        sql: req.sql,
        bind: bind as never,
      });
      const numAffectedRows = db.changes();
      const insertId = trimmed.startsWith('INSERT')
        ? Number(db.selectValue('SELECT last_insert_rowid()'))
        : null;
      return { rows: [], numAffectedRows, insertId };
    }

    case 'begin': {
      if (!db) throw new Error('Database not open');
      db.exec('BEGIN IMMEDIATE');
      return null;
    }

    case 'commit': {
      if (!db) throw new Error('Database not open');
      db.exec('COMMIT');
      return null;
    }

    case 'rollback': {
      if (!db) throw new Error('Database not open');
      db.exec('ROLLBACK');
      return null;
    }

    case 'pragmas': {
      if (!db) throw new Error('Database not open');
      return readPragmas(db);
    }

    case 'close': {
      if (db) {
        db.close();
        db = null;
      }
      if (activePoolUtil?.pauseVFS) {
        activePoolUtil.pauseVFS();
        activePoolUtil = null;
      }
      return null;
    }
  }
}

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  void handleRequest(req)
    .then((data) => {
      const resp: WorkerResponse = { id: req.id, ok: true, data };
      self.postMessage(resp);
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const resp: WorkerResponse = { id: req.id, ok: false, error: message };
      self.postMessage(resp);
    });
});
