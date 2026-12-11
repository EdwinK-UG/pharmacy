/**
 * T17 / R1-P2 (d): the PWA's projection replay runs inside the SQLite worker. This drives the
 * worker's own code (`replayInWorker` over `runStatement`) on a real SQLite-WASM database, in
 * memory under Node, with the transaction opened from "outside" exactly as the main thread's
 * `begin` request does, and checks it leaves the same projections a replay on the main thread
 * leaves, and nothing at all when it fails.
 *
 * Made-up products and numbers only (the repository is public).
 */
import { CommandBus, rebuildProjections, type CommandContext, type ReplayRunner } from '@dawa/core';
import {
  createDawaDb,
  runLedgerMigrations,
  type LedgerDatabase,
  type SqliteExecutor,
  type SqlitePragmaStatus,
  type SqliteQueryResult,
} from '@dawa/db';
import sqlite3InitModule, { type Database } from '@sqlite.org/sqlite-wasm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { replayInWorker } from './worker-replay.js';
import { runStatement } from './worker-sql.js';

/** The main thread's side: each call is one request the worker would answer. */
class MainThreadExecutor implements SqliteExecutor {
  readonly dialectKind = 'sqlite-wasm-opfs' as const;
  constructor(private readonly db: Database) {}
  execute<R = Record<string, unknown>>(
    sql: string,
    parameters: readonly unknown[] = [],
  ): Promise<SqliteQueryResult<R>> {
    const res = runStatement(this.db, sql, parameters);
    const out: SqliteQueryResult<R> = {
      rows: res.rows as R[],
      numAffectedRows: BigInt(res.numAffectedRows),
    };
    if (res.insertId !== null) out.insertId = BigInt(res.insertId);
    return Promise.resolve(out);
  }
  beginTransaction(): Promise<void> {
    this.db.exec('BEGIN IMMEDIATE');
    return Promise.resolve();
  }
  commitTransaction(): Promise<void> {
    this.db.exec('COMMIT');
    return Promise.resolve();
  }
  rollbackTransaction(): Promise<void> {
    this.db.exec('ROLLBACK');
    return Promise.resolve();
  }
  getPragmaStatus(): Promise<SqlitePragmaStatus> {
    return Promise.reject(new Error('not used here'));
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

let raw: Database;
let ledger: ReturnType<typeof createDawaDb<LedgerDatabase>>;
let calls: boolean[];
let runner: ReplayRunner;
let n = 0;
const ctx = (): CommandContext => ({
  tenantId: 'ten-wrk',
  branchId: 'br-main',
  deviceId: 'dev-wrk',
  actorUserId: 'usr-wrk',
  nowMs: Date.parse('2026-12-01T08:00:00.000Z') + (n += 1) * 1_000,
});

/** Every table but the checkpoint journal and the local sync keys, rows in a fixed order. */
function snapshot(): Record<string, string[]> {
  const tables = runStatement(
    raw,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'ckpt_%' AND name <> 'sync_local' ORDER BY name",
    [],
  ).rows.map((r) => String(r['name']));
  const out: Record<string, string[]> = {};
  for (const t of tables) {
    out[t] = runStatement(raw, `SELECT * FROM "${t}"`, [])
      .rows.map((r) => JSON.stringify(r))
      .sort();
  }
  return out;
}

/** Spoils the projections, so only a replay that really re-derives them can pass. */
function spoil(): void {
  raw.exec("UPDATE stock_levels SET qty_base = 0; UPDATE products SET brand_name = 'stale'");
}

const markDue = () =>
  ledger
    .insertInto('sync_local')
    .values({ key: 'replay_due', value: '2026-12-01T09:00:00.000Z' })
    .execute();

beforeEach(async () => {
  const sqlite3 = await sqlite3InitModule();
  raw = new sqlite3.oo1.DB(':memory:', 'c');
  raw.exec('PRAGMA foreign_keys = ON');
  ledger = createDawaDb<LedgerDatabase>(new MainThreadExecutor(raw));
  await runLedgerMigrations(ledger);
  calls = [];
  runner = (options) => {
    calls.push(options.fromCheckpoint);
    return replayInWorker(raw, options.fromCheckpoint, options.onProgress ?? (() => undefined));
  };
  const bus = await CommandBus.open(ledger, 'dev-wrk', 'unenforced');
  await bus.dispatch(
    {
      type: 'product.upserted',
      payload: { productId: 'p1', fields: { brandName: 'Worker Tabs', regClass: 'OTC' } },
    },
    ctx(),
  );
  await bus.dispatch(
    {
      type: 'product_unit.upserted',
      payload: {
        productId: 'p1',
        level: 'tab',
        name: 'Tablet',
        baseQty: 1,
        sellPriceUgx: 100,
        splittable: false,
      },
    },
    ctx(),
  );
  for (const [batchId, qtyBase] of [
    ['b1', 100],
    ['b2', 40],
  ] as const) {
    await bus.dispatch(
      {
        type: 'batch.received',
        payload: {
          batchId,
          productId: 'p1',
          batchNo: batchId.toUpperCase(),
          expiryDate: '2030-01-31',
          costPerBaseUnit: 10,
          receivedAt: '2026-12-01T07:00:00.000Z',
          qtyBase,
          movementId: `m-${batchId}`,
        },
      },
      ctx(),
    );
  }
  // A later edit of one field: the replay's last-writer-wins upsert must keep it.
  await bus.dispatch(
    {
      type: 'product.upserted',
      payload: { productId: 'p1', fields: { brandName: 'Worker Caps' } },
    },
    ctx(),
  );
});

afterEach(async () => {
  await ledger.destroy();
  raw.close();
});

describe('projection replay inside the SQLite worker (R1-P2 d)', () => {
  it('a due replay runs in the worker, reports progress, and leaves what a main-thread replay leaves', async () => {
    await rebuildProjections(ledger);
    const onMain = snapshot();
    const bus = await CommandBus.open(ledger, 'dev-wrk', 'unenforced', { replayRunner: runner });
    spoil();
    await markDue();
    const progress: Array<[number, number]> = [];
    expect(await bus.replayIfDue((done, total) => progress.push([done, total]))).toBe(true);
    expect(calls).toEqual([true]);
    expect(progress[0]).toEqual([0, 5]);
    expect(progress[progress.length - 1]).toEqual([5, 5]);
    expect(snapshot()).toEqual(onMain);
    expect(await bus.replayDue()).toBe(false);
    const product = await ledger
      .selectFrom('products')
      .select('brand_name')
      .where('id', '=', 'p1')
      .executeTakeFirst();
    expect(product?.brand_name).toBe('Worker Caps');
  });

  it('a full rebuild runs in the worker too, with the same result', async () => {
    await rebuildProjections(ledger);
    const onMain = snapshot();
    spoil();
    const { replayedOps } = await rebuildProjections(ledger, undefined, { runner });
    expect(replayedOps).toBe(5);
    expect(calls).toEqual([false]);
    expect(snapshot()).toEqual(onMain);
  });

  it('a replay that fails in the worker leaves nothing of itself behind', async () => {
    await rebuildProjections(ledger);
    const before = snapshot();
    const failing: ReplayRunner = (options) =>
      replayInWorker(raw, options.fromCheckpoint, (done) => {
        if (done > 0) throw new Error('worker stopped');
      });
    const bus = await CommandBus.open(ledger, 'dev-wrk', 'unenforced', { replayRunner: failing });
    await markDue();
    await expect(bus.replayIfDue()).rejects.toThrow(/worker stopped/);
    expect(snapshot()).toEqual(before);
    expect(await bus.replayDue()).toBe(true);
  });
});
