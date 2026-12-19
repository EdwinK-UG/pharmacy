import type {
  DbDialectKind,
  SqliteExecutor,
  SqlitePragmaStatus,
  SqliteQueryResult,
} from './executor.js';
import { acquireSingleTabLock, type TabLockHandle } from './tab-lock.js';

export type WorkerRequestPayload =
  | { kind: 'open'; dbName: string }
  | { kind: 'execute'; sql: string; parameters: readonly unknown[] }
  | { kind: 'begin' }
  | { kind: 'commit' }
  | { kind: 'rollback' }
  | { kind: 'pragmas' }
  | { kind: 'close' }
  /**
   * Replay the ledger's projections inside the worker, in the transaction already open on its
   * connection (R1-P2 (d)): one message instead of one per statement. The worker answers with
   * progress messages and then the number of ops replayed.
   */
  | { kind: 'replay'; fromCheckpoint: boolean };

export type WorkerRequest = WorkerRequestPayload & { id: number };

export type WorkerResponse =
  | { id: number; ok: true; data: unknown }
  | { id: number; ok: false; error: string }
  /** How far a `replay` request is; the final answer follows as an `ok` response. */
  | { id: number; progress: { done: number; total: number } };

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  onProgress?: (done: number, total: number) => void;
}

export interface SqliteWasmWorkerOptions {
  terminateOnClose?: boolean;
}

/**
 * Browser PWA SQLite executor communicating with a dedicated Web Worker
 * hosting @sqlite.org/sqlite-wasm over OPFS SAH-pool VFS.
 */
export class SqliteWasmWorkerExecutor implements SqliteExecutor {
  readonly dialectKind: DbDialectKind = 'sqlite-wasm-opfs';
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private tabLock: TabLockHandle | null = null;
  private readonly terminateOnClose: boolean;
  private readonly onMessage: (event: MessageEvent<WorkerResponse>) => void;
  private readonly onError: (event: ErrorEvent) => void;

  constructor(
    private readonly worker: Worker,
    options: SqliteWasmWorkerOptions = {},
  ) {
    this.terminateOnClose = options.terminateOnClose ?? true;
    this.onMessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      if ('progress' in msg) {
        entry.onProgress?.(msg.progress.done, msg.progress.total);
        return;
      }
      this.pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg.data);
      } else {
        entry.reject(new Error(msg.error));
      }
    };
    this.onError = (event: ErrorEvent) => {
      const err = new Error(event.message || 'SQLite Web Worker error');
      for (const [, entry] of this.pending) {
        entry.reject(err);
      }
      this.pending.clear();
    };
    this.worker.addEventListener('message', this.onMessage);
    this.worker.addEventListener('error', this.onError);
  }

  private call<T>(
    req: WorkerRequestPayload,
    onProgress?: (done: number, total: number) => void,
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        ...(onProgress ? { onProgress } : {}),
      });
      this.worker.postMessage({ ...req, id });
    });
  }

  /**
   * Runs the projection replay inside the worker, where the database lives, in the transaction the
   * caller holds open on this connection (core's `ReplayRunner`, R1-P2 (d)). Returns the number of
   * ops replayed. Statements never cross the worker boundary one by one.
   */
  replayProjections(options: {
    fromCheckpoint: boolean;
    onProgress?: (done: number, total: number) => void;
  }): Promise<number> {
    return this.call<number>(
      { kind: 'replay', fromCheckpoint: options.fromCheckpoint },
      options.onProgress,
    );
  }

  async open(dbName = '/dawa-spike.sqlite3'): Promise<SqlitePragmaStatus> {
    if (!this.tabLock) {
      this.tabLock = await acquireSingleTabLock(`dawa-opfs:${dbName}`);
    }
    let storagePersisted: boolean | null = null;
    if (typeof navigator !== 'undefined' && typeof navigator.storage?.persist === 'function') {
      try {
        storagePersisted = await navigator.storage.persist();
      } catch {
        storagePersisted = false;
      }
    }
    try {
      const status = await this.call<SqlitePragmaStatus>({ kind: 'open', dbName });
      return { ...status, storagePersisted };
    } catch (err) {
      this.tabLock?.release();
      this.tabLock = null;
      throw err;
    }
  }

  async execute<R = Record<string, unknown>>(
    sql: string,
    parameters: readonly unknown[] = [],
  ): Promise<SqliteQueryResult<R>> {
    const res = await this.call<{
      rows: R[];
      numAffectedRows: number;
      insertId: number | null;
    }>({ kind: 'execute', sql, parameters });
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
    await this.call({ kind: 'begin' });
  }

  async commitTransaction(): Promise<void> {
    await this.call({ kind: 'commit' });
  }

  async rollbackTransaction(): Promise<void> {
    await this.call({ kind: 'rollback' });
  }

  async getPragmaStatus(): Promise<SqlitePragmaStatus> {
    return this.call<SqlitePragmaStatus>({ kind: 'pragmas' });
  }

  async close(): Promise<void> {
    try {
      await this.call({ kind: 'close' });
    } finally {
      this.worker.removeEventListener('message', this.onMessage);
      this.worker.removeEventListener('error', this.onError);
      if (this.terminateOnClose) {
        this.worker.terminate();
      }
      this.tabLock?.release();
      this.tabLock = null;
    }
  }
}
