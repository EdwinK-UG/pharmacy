/**
 * T17 / R1-P2 (c), (e): a replay reads the ops page by page in (hlc, id) order, reports progress,
 * lets the event loop run between pages, and a rebuild can set the sync checkpoint when it is done.
 * Paging must not change the result: projections equal a single-page replay, table by table.
 *
 * Made-up products and numbers only (the repository is public).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkpointPosition, rebuildProjections, replayProjections } from './projections.js';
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
