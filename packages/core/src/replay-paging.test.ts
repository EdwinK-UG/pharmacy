/**
 * T17 / R1-P2 (c), (e): a replay reads the ops page by page in (hlc, id) order, reports progress,
 * lets the event loop run between pages, and a rebuild can set the sync checkpoint when it is done.
 * Paging must not change the result: projections equal a single-page replay, table by table.
 *
 * Made-up products and numbers only (the repository is public).
 */
import {
  createDawaDb,
  runLedgerMigrations,
  type LedgerDatabase,
  type SqliteQueryResult,
} from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkpointPosition,
  rebuildProjections,
  replayProjections,
  takeCheckpoint,
} from './projections.js';
import { firstDifference, projectionSnapshot } from './sync-sim.testkit.js';
import {
  addProduct,
  openTestShift,
  receiveBatch,
  setupHarness,
  type TestHarness,
} from './test-harness.js';

let h: TestHarness;
beforeEach(async () => {
  h = await setupHarness();
  for (const p of ['p1', 'p2', 'p3']) {
    await addProduct(h, p);
    await receiveBatch(h, {
      batchId: `b-${p}`,
      productId: p,
      expiryDate: '2029-02-01',
      qtyBase: 500,
    });
  }
  await openTestShift(h, 'shift-1');
  for (let i = 0; i < 8; i += 1) {
    const p = `p${String((i % 3) + 1)}`;
    await h.bus.dispatch(
      {
        type: 'sale.completed',
        payload: {
          saleId: `s-${String(i)}`,
          number: `RCP-PG-${String(i)}`,
          channel: 'retail',
          cashierId: 'usr-clerk',
          shiftId: 'shift-1',
          subtotalUgx: 800,
          discountUgx: 0,
          taxUgx: 0,
          totalUgx: 800,
          roundingUgx: 0,
          createdAt: '2026-11-28T08:00:00.000Z',
          lines: [
            {
              lineId: `l-${String(i)}`,
              productId: p,
              batchId: `b-${p}`,
              movementId: `m-${String(i)}`,
              unitLevel: 'tablet',
              qty: 2,
              qtyBase: 2,
              unitPriceUgx: 400,
              discountUgx: 0,
              costBaseUgx: 200,
            },
          ],
          payments: [{ paymentId: `pay-${String(i)}`, method: 'cash', amountUgx: 800 }],
        },
      },
      h.ctx(),
    );
  }
});
afterEach(() => h.close());

async function opCount(): Promise<number> {
  const row = await h.db
    .selectFrom('ops')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

describe('paged replay (R1-P2)', () => {
  it('three ops a page gives exactly the projections of one page, with progress from 0 to all', async () => {
    const total = await opCount();
    expect(total).toBeGreaterThan(20);
    await rebuildProjections(h.db);
    const onePage = await projectionSnapshot(h.db);

    const progress: Array<[number, number]> = [];
    const replayed = await h.db
      .transaction()
      .execute((trx) =>
        replayProjections(trx, { pageOps: 3, onProgress: (d, t) => progress.push([d, t]) }),
      );
    expect(replayed).toBe(total);
    expect(firstDifference(onePage, await projectionSnapshot(h.db))).toBeNull();
    expect(progress[0]).toEqual([0, total]);
    expect(progress[progress.length - 1]).toEqual([total, total]);
    for (let i = 1; i < progress.length; i += 1) {
      expect((progress[i] as [number, number])[0]).toBeGreaterThan(
        (progress[i - 1] as [number, number])[0],
      );
    }
  });

  it('lets the event loop run between pages (a timer queued before the replay fires during it)', async () => {
    let fired = false;
    let firedBeforeEnd = false;
    setTimeout(() => {
      fired = true;
    }, 0);
    const total = await opCount();
    await h.db.transaction().execute((trx) =>
      replayProjections(trx, {
        pageOps: 3,
        onProgress: (done) => {
          if (done === total) firedBeforeEnd = fired;
        },
      }),
    );
    expect(firedBeforeEnd).toBe(true);
  });

  it('a rebuild can set the sync checkpoint at the newest op when it commits', async () => {
    await rebuildProjections(h.db);
    expect(await checkpointPosition(h.db)).toBeNull();
    await rebuildProjections(h.db, undefined, { checkpoint: true });
    const newest = await h.db
      .selectFrom('ops')
      .select(['hlc', 'id'])
      .orderBy('hlc', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect(await checkpointPosition(h.db)).toEqual(newest);
  });
});

describe('the page query (review #164)', () => {
  /** Records every statement, so a test can ask SQLite how it plans the replay's own queries. */
  class Recording extends NodeSqliteExecutor {
    readonly seen: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    override execute<R = Record<string, unknown>>(
      sql: string,
      parameters: readonly unknown[] = [],
    ): Promise<SqliteQueryResult<R>> {
      this.seen.push({ sql, parameters });
      return super.execute<R>(sql, parameters);
    }
  }

  async function ledgerWith(
    ops: Array<{ id: string; hlc: string; productId: string }>,
  ): Promise<{ executor: Recording; db: ReturnType<typeof createDawaDb<LedgerDatabase>> }> {
    const executor = new Recording(':memory:');
    const db = createDawaDb<LedgerDatabase>(executor);
    await runLedgerMigrations(db);
    for (const [i, o] of ops.entries()) {
      await db
        .insertInto('ops')
        .values({
          id: o.id,
          tenant_id: 'ten-pilot',
          branch_id: 'br-main',
          device_id: 'dev-old',
          seq: i + 1,
          hlc: o.hlc,
          actor_user_id: 'usr-clerk',
          approver_user_id: null,
          type: 'product.upserted',
          payload: JSON.stringify({
            productId: o.productId,
            fields: { brandName: `Page Tabs ${o.id}`, regClass: 'OTC' },
          }),
          schema_version: 1,
          prev_hash: '',
          hash: 'x',
        })
        .execute();
    }
    return { executor, db };
  }

  it('reads each page and the count with a range on idx_ops_hlc_id, not a scan from op 1', async () => {
    const ops = Array.from({ length: 7 }, (_, i) => ({
      id: `op-${String(i).padStart(2, '0')}`,
      hlc: `${String(1_764_000_000_000 + i).padStart(16, '0')}-0000-dev-old`,
      productId: `pq-${String(i)}`,
    }));
    const { executor, db } = await ledgerWith(ops.slice(0, 4));
    try {
      await rebuildProjections(db);
      await takeCheckpoint(db);
      for (const [i, o] of ops.slice(4).entries()) {
        await db
          .insertInto('ops')
          .values({
            id: o.id,
            tenant_id: 'ten-pilot',
            branch_id: 'br-main',
            device_id: 'dev-old',
            seq: 5 + i,
            hlc: o.hlc,
            actor_user_id: 'usr-clerk',
            approver_user_id: null,
            type: 'product.upserted',
            payload: JSON.stringify({
              productId: o.productId,
              fields: { brandName: `Page Tabs ${o.id}`, regClass: 'OTC' },
            }),
            schema_version: 1,
            prev_hash: '',
            hash: 'x',
          })
          .execute();
      }
      executor.seen.length = 0;
      // From the checkpoint (the count has a lower bound), two ops a page (later pages too).
      const done = await db
        .transaction()
        .execute((trx) => replayProjections(trx, { fromCheckpoint: true, pageOps: 2 }));
      expect(done).toBe(3);
      const keyset = executor.seen.filter(
        (s) => /from "ops"/i.test(s.sql) && /"hlc"/.test(s.sql) && /[>]/.test(s.sql),
      );
      expect(keyset.length).toBeGreaterThanOrEqual(2);
      for (const s of keyset) {
        const plan = await executor.execute<{ detail: string }>(
          `EXPLAIN QUERY PLAN ${s.sql}`,
          s.parameters,
        );
        const details = plan.rows.map((r) => r.detail).join(' | ');
        expect(details, s.sql).toMatch(
          /SEARCH ops USING (COVERING )?INDEX idx_ops_hlc_id \(\(hlc,id\)>/,
        );
      }
    } finally {
      await db.destroy();
    }
  });

  it('ops with the same hlc across a page boundary are each applied exactly once, in id order', async () => {
    const hlc = '0001764000000000-0000-dev-old';
    const { db } = await ledgerWith([
      { id: 'op-a', hlc, productId: 'pt-1' },
      { id: 'op-b', hlc, productId: 'pt-2' },
      { id: 'op-c', hlc, productId: 'pt-3' },
      { id: 'op-d', hlc: '0001764000000001-0000-dev-old', productId: 'pt-4' },
    ]);
    try {
      const done = await db.transaction().execute((trx) => replayProjections(trx, { pageOps: 2 }));
      expect(done).toBe(4);
      const names = await db
        .selectFrom('products')
        .select(['id', 'brand_name'])
        .orderBy('id')
        .execute();
      expect(names.map((n) => n.id)).toEqual(['pt-1', 'pt-2', 'pt-3', 'pt-4']);
      // Pages of 2 split the three equal-hlc ops after op-b: op-c is read once, on the next page.
      const again = await db.transaction().execute((trx) => replayProjections(trx, { pageOps: 1 }));
      expect(again).toBe(4);
    } finally {
      await db.destroy();
    }
  });
});
