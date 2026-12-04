/**
 * [PERF] The projection checkpoint's undo journal (ADR-025 §7) costs the sale path a few triggers
 * per written row. This measures one cash sale (the busiest everyday command: a sale, its lines,
 * payment, stock movement and level) with the journal off and on, in alternating blocks so drift in
 * the machine's speed hits both alike, and holds it to the budget. Made-up data only.
 */
import { describe, expect, it } from 'vitest';
import {
  checkpointJournalSize,
  checkpointPosition,
  dropCheckpoint,
  takeCheckpoint,
} from './projections.js';
import { newSimDevice, simCtx, simDispatch, type SimDevice } from './sync-sim.testkit.js';

const T0 = Date.UTC(2026, 11, 4, 8, 0, 0);
const PRODUCTS = Array.from({ length: 40 }, (_, i) => `prod-${String(i)}`);

/** One sale writes this many ms at most at p95 with the journal on (PLAN §4.1: scan to line 100 ms). */
const SALE_P95_BUDGET_MS = 50;

async function seed(d: SimDevice): Promise<void> {
  for (const p of PRODUCTS) {
    await simDispatch(d, {
      type: 'product.upserted',
      payload: { productId: p, fields: { brandName: `Sim ${p}`, regClass: 'OTC' } },
    });
    await simDispatch(d, {
      type: 'product_unit.upserted',
      payload: {
        productId: p,
        level: 'tab',
        name: 'Tablet',
        baseQty: 1,
        sellPriceUgx: 500,
        splittable: false,
      },
    });
    await simDispatch(d, {
      type: 'batch.received',
      payload: {
        batchId: `b-${p}`,
        productId: p,
        batchNo: `BN-${p}`,
        expiryDate: '2029-03-31',
        costPerBaseUnit: 150,
        receivedAt: new Date(d.clockMs).toISOString(),
        qtyBase: 100_000,
        movementId: `m-rcv-${p}`,
      },
    });
  }
  await simDispatch(d, {
    type: 'shift.opened',
    payload: {
      shiftId: d.shiftId,
      userId: 'usr-sim',
      openingFloatUgx: 0,
      openedAt: new Date(d.clockMs).toISOString(),
    },
  });
}

let n = 0;
async function timedSale(d: SimDevice): Promise<number> {
  n += 1;
  const id = String(n);
  const lines = [0, 1, 2].map((k) => {
    const p = `prod-${String((n * 3 + k) % PRODUCTS.length)}`;
    return {
      lineId: `sl-${id}-${String(k)}`,
      productId: p,
      batchId: `b-${p}`,
      movementId: `m-sale-${id}-${String(k)}`,
      unitLevel: 'tab',
      qty: 2,
      qtyBase: 2,
      unitPriceUgx: 500,
      discountUgx: 0,
      costBaseUgx: 150,
    };
  });
  d.clockMs += 1_000;
  const t = performance.now();
  await d.bus.dispatch(
    {
      type: 'sale.completed',
      payload: {
        saleId: `s-${id}`,
        number: `RCP-${id}`,
        channel: 'retail',
        cashierId: 'usr-sim',
        shiftId: d.shiftId,
        subtotalUgx: 3_000,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: 3_000,
        roundingUgx: 0,
        createdAt: new Date(d.clockMs).toISOString(),
        lines,
        payments: [{ paymentId: `p-${id}`, method: 'cash', amountUgx: 3_000 }],
      },
    },
    simCtx(d),
  );
  return performance.now() - t;
}

const pct = (xs: number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? NaN;
};

describe('[PERF] sale latency with the checkpoint journal on and off', () => {
  it(`a 3-line cash sale stays within ${String(SALE_P95_BUDGET_MS)} ms p95 with the journal on`, async () => {
    const d = await newSimDevice('dev0', T0);
    try {
      await seed(d);
      for (let i = 0; i < 20; i++) await timedSale(d); // warm up
      const off: number[] = [];
      const on: number[] = [];
      for (let block = 0; block < 10; block++) {
        await dropCheckpoint(d.db);
        expect(await checkpointPosition(d.db)).toBeNull();
        for (let i = 0; i < 30; i++) off.push(await timedSale(d));
        expect(await takeCheckpoint(d.db)).toBe(true);
        for (let i = 0; i < 30; i++) on.push(await timedSale(d));
        // The journal really recorded the sales.
        expect(await checkpointJournalSize(d.db)).toBeGreaterThan(0);
      }
      const row = {
        offP50: pct(off, 0.5),
        onP50: pct(on, 0.5),
        offP95: pct(off, 0.95),
        onP95: pct(on, 0.95),
      };
      const fmt = Object.fromEntries(
        Object.entries(row).map(([k, v]) => [k, Number(v.toFixed(2))]),
      );
      console.log(`[PERF] sale.completed (3 lines) ms ${JSON.stringify(fmt)}`);
      expect(row.onP95, 'sale p95 with the journal on').toBeLessThan(SALE_P95_BUDGET_MS);
      // The journal adds a few row copies per sale: well under doubling the median.
      expect(row.onP50, 'journal overhead on the median sale').toBeLessThan(row.offP50 * 2 + 1);
    } finally {
      await d.db.destroy();
    }
  }, 120_000);
});
