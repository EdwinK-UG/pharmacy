import type {
  DbDialectKind,
  SqliteExecutor,
  SqlitePragmaStatus,
  SqliteQueryResult,
} from './executor.js';

export type WorkerRequestPayload =
  | { kind: 'open'; dbName: string }
  | { kind: 'execute'; sql: string; parameters: readonly unknown[] }
  | { kind: 'begin' }
  | { kind: 'commit' }
  | { kind: 'rollback' }
  | { kind: 'pragmas' }
  | { kind: 'close' };

export type WorkerRequest = WorkerRequestPayload & { id: number };

export type WorkerResponse =
  | { id: number; ok: true; data: unknown }
  | { id: number; ok: false; error: string };

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * Browser PWA SQLite executor communicating with a dedicated Web Worker
 * hosting @sqlite.org/sqlite-wasm over OPFS SAH-pool VFS.
 */
export class SqliteWasmWorkerExecutor implements SqliteExecutor {
  readonly dialectKind: DbDialectKind = 'sqlite-wasm-opfs';
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  constructor(private readonly worker: Worker) {
    this.worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg.data);
      } else {
        entry.reject(new Error(msg.error));
      }
    });
    this.worker.addEventListener('error', (event: ErrorEvent) => {
      const err = new Error(event.message || 'SQLite Web Worker error');
      for (const [, entry] of this.pending) {
        entry.reject(err);
      }
      this.pending.clear();
    });
  }

  private call<T>(req: WorkerRequestPayload): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      this.worker.postMessage({ ...req, id });
    });
  }

  async open(dbName = '/dawa-spike.sqlite3'): Promise<SqlitePragmaStatus> {
    let storagePersisted: boolean | null = null;
    if (typeof navigator !== 'undefined' && typeof navigator.storage?.persist === 'function') {
      try {
        storagePersisted = await navigator.storage.persist();
      } catch {
        storagePersisted = false;
      }
    }
    const status = await this.call<SqlitePragmaStatus>({ kind: 'open', dbName });
    return { ...status, storagePersisted };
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
    await this.call({ kind: 'close' });
    this.worker.terminate();
  }
}
