import {
  CompiledQuery,
  Kysely,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type QueryResult,
  type TransactionSettings,
} from 'kysely';
import type { SqliteExecutor } from './executor.js';

class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async acquire(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.chain;
    this.chain = prev.then(() => next);
    await prev;
    return release;
  }
}

class DawaSqliteConnection implements DatabaseConnection {
  constructor(private readonly executor: SqliteExecutor) {}

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const result = await this.executor.execute<R>(compiledQuery.sql, compiledQuery.parameters);
    return {
      rows: result.rows,
      ...(result.numAffectedRows !== undefined ? { numAffectedRows: result.numAffectedRows } : {}),
      ...(result.insertId !== undefined ? { insertId: result.insertId } : {}),
    };
  }

  // eslint-disable-next-line require-yield
  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error('Streaming queries are not supported by DawaSqliteConnection');
  }
}

class DawaSqliteDriver implements Driver {
  private readonly connection: DawaSqliteConnection;
  private readonly mutex = new AsyncMutex();
  private releaseLock: (() => void) | null = null;

  constructor(private readonly executor: SqliteExecutor) {
    this.connection = new DawaSqliteConnection(executor);
  }

  async init(): Promise<void> {
    // Initialization happens when the executor is opened.
  }

  async acquireConnection(): Promise<DatabaseConnection> {
    this.releaseLock = await this.mutex.acquire();
    return this.connection;
  }

  async beginTransaction(
    _connection: DatabaseConnection,
    _settings: TransactionSettings,
  ): Promise<void> {
    await this.executor.beginTransaction();
  }

  async commitTransaction(_connection: DatabaseConnection): Promise<void> {
    await this.executor.commitTransaction();
  }

  async rollbackTransaction(_connection: DatabaseConnection): Promise<void> {
    try {
      await this.executor.rollbackTransaction();
    } catch (err) {
      // After a full disk, an I/O error or running out of memory, SQLite may already have rolled
      // the transaction back itself. ROLLBACK then fails, and throwing that would hide the error
      // that caused it ("cannot rollback" in place of "database or disk is full").
      if (err instanceof Error && /no transaction is active/i.test(err.message)) return;
      throw err;
    }
  }

  async releaseConnection(_connection: DatabaseConnection): Promise<void> {
    const release = this.releaseLock;
    this.releaseLock = null;
    release?.();
  }

  async destroy(): Promise<void> {
    await this.executor.close();
  }
}

export class DawaSqliteDialect implements Dialect {
  constructor(private readonly executor: SqliteExecutor) {}

  createAdapter(): SqliteAdapter {
    return new SqliteAdapter();
  }

  createDriver(): Driver {
    return new DawaSqliteDriver(this.executor);
  }

  createIntrospector(db: Kysely<unknown>): SqliteIntrospector {
    return new SqliteIntrospector(db);
  }

  createQueryCompiler(): SqliteQueryCompiler {
    return new SqliteQueryCompiler();
  }
}

/**
 * Creates a Kysely instance backed by DawaSqliteDialect.
 *
 * IMPORTANT: Maintain a single app-wide SqliteExecutor + Kysely instance per open database.
 * DawaSqliteDriver's internal AsyncMutex serialises concurrent queries/transactions within
 * one instance only.
 */
export function createDawaDb<DB>(executor: SqliteExecutor): Kysely<DB> {
  return new Kysely<DB>({
    dialect: new DawaSqliteDialect(executor),
  });
}
