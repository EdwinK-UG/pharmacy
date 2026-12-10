import {
  REQUIRED_SQLITE_PRAGMAS,
  type SqlitePragmaStatus,
  type WorkerRequest,
  type WorkerResponse,
} from '@dawa/db';
import sqlite3InitModule, { type Database, type Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { runStatement } from './worker-sql.js';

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
      return runStatement(db, req.sql, req.parameters);
    }

    case 'replay': {
      if (!db) throw new Error('Database not open');
      // Loaded on first use: core's replay code is not on the worker's start-up path.
      const { replayInWorker } = await import('./worker-replay.js');
      const id = req.id;
      return replayInWorker(db, req.fromCheckpoint, (done, total) => {
        const progress: WorkerResponse = { id, progress: { done, total } };
        self.postMessage(progress);
      });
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

// One request at a time, in arrival order: a replay yields between pages, and nothing may run on
// the connection in between (the caller's transaction is open around it).
let queue: Promise<void> = Promise.resolve();

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  queue = queue.then(() =>
    handleRequest(req)
      .then((data) => {
        const resp: WorkerResponse = { id: req.id, ok: true, data };
        self.postMessage(resp);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        const resp: WorkerResponse = { id: req.id, ok: false, error: message };
        self.postMessage(resp);
      }),
  );
});
