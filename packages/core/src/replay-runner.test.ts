/**
 * T17 / R1-P2 (d): a replay can run "where the database lives" (the PWA's SQLite worker) through a
 * `ReplayRunner`: the bus and `rebuildProjections` hand it the whole replay instead of sending every
 * statement across the worker boundary. The worker runs the same `replayProjections` on the same
 * connection, inside the transaction the caller holds open. Here a second Kysely on the same Node
 * SQLite connection plays the worker, exactly as the worker's own Kysely does there.
 *
 * Made-up products and numbers only (the repository is public).
 */
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import type { Kysely, Transaction } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CommandBus, type CommandContext } from './command-bus.js';
import { rebuildProjections, replayProjections, type ReplayRunner } from './projections.js';
import { firstDifference, projectionSnapshot } from './sync-sim.testkit.js';

let db: Kysely<LedgerDatabase>;
let near: Kysely<LedgerDatabase>;
let calls: Array<{ fromCheckpoint: boolean }>;
let runner: ReplayRunner;
let n = 0;
const ctx = (): CommandContext => ({
  tenantId: 'ten-run',
  branchId: 'br-main',
  deviceId: 'dev-run',
  actorUserId: 'usr-run',
  nowMs: Date.parse('2026-12-01T08:00:00.000Z') + (n += 1) * 1_000,
});

beforeEach(async () => {
  const exec = new NodeSqliteExecutor(':memory:');
  db = createDawaDb<LedgerDatabase>(exec);
  await runLedgerMigrations(db);
  // The "worker": its own Kysely, same connection, so it runs inside whatever transaction is open.
  near = createDawaDb<LedgerDatabase>(exec);
  calls = [];
  runner = (options) => {
    calls.push({ fromCheckpoint: options.fromCheckpoint });
    return replayProjections(near as unknown as Transaction<LedgerDatabase>, options);
  };
  const bus = await CommandBus.open(db, 'dev-run', 'unenforced');
  await bus.dispatch(
    {
      type: 'product.upserted',
      payload: { productId: 'p1', fields: { brandName: 'Run Tabs', regClass: 'OTC' } },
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
  await bus.dispatch(
    {
      type: 'batch.received',
      payload: {
        batchId: 'b1',
        productId: 'p1',
        batchNo: 'B1',
        expiryDate: '2030-01-31',
        costPerBaseUnit: 10,
        receivedAt: '2026-12-01T07:00:00.000Z',
        qtyBase: 100,
        movementId: 'm-b1',
      },
    },
    ctx(),
  );
});
afterEach(async () => {
  await db.destroy();
});

const markDue = () =>
  db
    .insertInto('sync_local')
    .values({ key: 'replay_due', value: '2026-12-01T09:00:00.000Z' })
    .execute();

describe('replay where the database lives (R1-P2 d)', () => {
  it('the bus hands a due replay to the runner, with progress, and gets what a local replay gives', async () => {
    await rebuildProjections(db);
    const local = await projectionSnapshot(db);
    const bus = await CommandBus.open(db, 'dev-run', 'unenforced', { replayRunner: runner });
    await markDue();
    const progress: number[] = [];
    expect(await bus.replayIfDue((done) => progress.push(done))).toBe(true);
    expect(calls).toEqual([{ fromCheckpoint: true }]);
    expect(progress[progress.length - 1]).toBe(3);
    expect(firstDifference(local, await projectionSnapshot(db))).toBeNull();
    expect(await bus.replayDue()).toBe(false);
  });

  it('rebuildProjections hands the full replay to the runner', async () => {
    await rebuildProjections(db);
    const local = await projectionSnapshot(db);
    const { replayedOps } = await rebuildProjections(db, undefined, { runner });
    expect(replayedOps).toBe(3);
    expect(calls).toEqual([{ fromCheckpoint: false }]);
    expect(firstDifference(local, await projectionSnapshot(db))).toBeNull();
  });

  it('a runner that fails part way leaves nothing of the replay behind (one transaction)', async () => {
    const broken: ReplayRunner = async (options) => {
      // Empties the projections like a replay does, then fails before re-deriving them.
      await replayProjections(near as unknown as Transaction<LedgerDatabase>, {
        ...options,
        onProgress: (done) => {
          if (done > 0) throw new Error('worker lost');
        },
      });
      return 0;
    };
    const bus = await CommandBus.open(db, 'dev-run', 'unenforced', { replayRunner: broken });
    await markDue();
    await expect(bus.replayIfDue()).rejects.toThrow(/worker lost/);
    const level = await db
      .selectFrom('stock_levels')
      .select('qty_base')
      .where('batch_id', '=', 'b1')
      .executeTakeFirst();
    expect(level?.qty_base).toBe(100);
    expect(await bus.replayDue()).toBe(true);
  });
});
