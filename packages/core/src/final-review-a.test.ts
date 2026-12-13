import { describe, expect, it } from 'vitest';
import { priceSplitPieces } from './cart-alloc.js';
import { AUTO_DOCUMENT_NUMBER, computeShiftZReport } from './pos-rules.js';
import { rebuildProjections } from './projections.js';
import { SaleValidationError } from './sale-guards.js';
import { addProduct, receiveBatch, setupHarness, type TestHarness } from './test-harness.js';

/**
 * Final Phase 1 review, Fix PR A: counter, stock and money correctness (MUST 2, SHOULD 5-8, 12, 13).
 * Every scenario ends with a rebuild-parity check: the guards live in the command layer, so a
 * rebuild from the op log must still give identical projections and Z-reports.
 */

let n = 0;
const id = (p: string): string => `${p}-${String((n += 1))}`;

async function openShift(h: TestHarness, shiftId: string, float = 0): Promise<void> {
  await h.bus.dispatch(
    {
      type: 'shift.opened',
      payload: {
        shiftId,
        userId: 'usr-clerk',
        openingFloatUgx: float,
        openedAt: '2026-11-28T06:00:00.000Z',
      },
    },
    h.ctx(),
  );
}

async function closeShift(h: TestHarness, shiftId: string): Promise<void> {
  const z = await computeShiftZReport(h.db, shiftId);
  await h.bus.dispatch(
    {
      type: 'shift.closed',
      payload: {
        shiftId,
        closedAt: '2026-11-28T18:00:00.000Z',
        countedCashUgx: z.expectedCashUgx as number,
        expectedCashUgx: z.expectedCashUgx as number,
      },
    },
    h.ctx(),
  );
}

interface SaleOpts {
  shiftId?: string | null;
  batchId: string | null;
  qty?: number;
  price?: number;
  discount?: number;
  payments?: { method: 'cash' | 'momo_mtn'; amountUgx: number }[];
}

function salePayload(o: SaleOpts, saleId = id('sale')) {
  const qty = o.qty ?? 10;
  const price = o.price ?? 400;
  const discount = o.discount ?? 0;
  const total = qty * price - discount;
  return {
    saleId,
    number: `RCP-T1-${saleId}`,
    channel: 'retail' as const,
    cashierId: 'usr-clerk',
    ...(o.shiftId === undefined ? { shiftId: 'shift-1' } : { shiftId: o.shiftId }),
    subtotalUgx: qty * price,
    discountUgx: discount,
    taxUgx: 0,
    totalUgx: total,
    roundingUgx: 0,
    createdAt: '2026-11-28T08:00:00.000Z',
    lines: [
      {
        lineId: `ln-${saleId}`,
        productId: 'p1',
        batchId: o.batchId,
        movementId: `mov-${saleId}`,
        unitLevel: 'tablet',
        qty,
        qtyBase: qty,
        unitPriceUgx: price,
        discountUgx: discount,
        costBaseUgx: 200,
      },
    ],
    payments: (o.payments ?? [{ method: 'cash' as const, amountUgx: total }]).map((p, i) => ({
      paymentId: `pay-${saleId}-${String(i)}`,
      ...p,
    })),
  };
}

const sell = (h: TestHarness, o: SaleOpts, saleId?: string) =>
  h.bus.dispatch({ type: 'sale.completed', payload: salePayload(o, saleId) }, h.ctx());

async function setup(): Promise<TestHarness> {
  const h = await setupHarness();
  await addProduct(h, 'p1');
  await openShift(h, 'shift-1', 5_000);
  return h;
}

async function projectionSnapshot(h: TestHarness) {
  const q = async (t: string) => {
    const { sql } = await import('kysely');
    return (await sql.raw(`SELECT * FROM ${t} ORDER BY 1, 2`).execute(h.db)).rows;
  };
  const shifts = (await h.db.selectFrom('shifts').select('id').execute()).map((s) => s.id);
  const z = [];
  for (const s of shifts.sort()) z.push(await computeShiftZReport(h.db, s));
  return {
    levels: await q('stock_levels'),
    movements: await q('stock_movements'),
    unallocated: await q('unallocated_stock_movements'),
    sales: await q('sales'),
    cashEvents: await q('shift_cash_events'),
    z,
  };
}

async function expectRebuildParity(h: TestHarness): Promise<void> {
  const before = await projectionSnapshot(h);
  await rebuildProjections(h.db);
  expect(await projectionSnapshot(h)).toEqual(before);
}

const qtyOf = async (h: TestHarness, batchId: string): Promise<number> =>
  (
    await h.db
      .selectFrom('stock_levels')
      .select('qty_base')
      .where('batch_id', '=', batchId)
      .executeTakeFirst()
  )?.qty_base ?? 0;

async function voidSale(h: TestHarness, saleId: string, shiftId: string | null = 'shift-1') {
  const lines = await h.db
    .selectFrom('sale_lines')
    .selectAll()
    .where('sale_id', '=', saleId)
    .execute();
  return h.bus.dispatch(
    {
      type: 'sale.voided',
      payload: {
        voidId: id('void'),
        originalSaleId: saleId,
        reason: 'wrong item',
        voidedAt: '2026-11-28T09:00:00.000Z',
        ...(shiftId ? { shiftId } : {}),
        lines: lines.map((l) => ({
          movementId: id('mov-void'),
          ...(l.batch_id === null ? { originalMovementId: l.movement_id as string } : {}),
          batchId: l.batch_id,
          productId: l.product_id,
          qtyBase: l.qty_base,
        })),
      },
    },
    h.ctx(),
  );
}

describe('MUST 2: voiding a no-stock sale after a delivery has covered it', () => {
  it('fully covered: the batch goes back to what it was', async () => {
    const h = await setup();
    try {
      await sell(h, { batchId: null }, 'sale-a');
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 100,
      });
      expect(await qtyOf(h, 'b1')).toBe(90);
      await voidSale(h, 'sale-a');
      expect(await qtyOf(h, 'b1')).toBe(100);
      const row = await h.db
        .selectFrom('unallocated_stock_movements')
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(row.qty_base).toBe(0);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('partly covered: the covered part goes back and the open rest is cancelled, never charged later', async () => {
    const h = await setup();
    try {
      await sell(h, { batchId: null }, 'sale-a');
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 4,
      });
      expect(await qtyOf(h, 'b1')).toBe(0);
      await voidSale(h, 'sale-a');
      expect(await qtyOf(h, 'b1')).toBe(4);
      const row = await h.db
        .selectFrom('unallocated_stock_movements')
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(row.reconciled_batch_id).toBe('VOIDED');
      await receiveBatch(h, {
        batchId: 'b2',
        productId: 'p1',
        expiryDate: '2029-12-31',
        qtyBase: 100,
      });
      expect(await qtyOf(h, 'b2')).toBe(100);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('spread over two deliveries, and two no-stock lines of one product, each voided exactly', async () => {
    const h = await setup();
    try {
      await sell(h, { batchId: null, qty: 10 }, 'sale-a');
      await sell(h, { batchId: null, qty: 10 }, 'sale-b');
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 12,
      });
      await receiveBatch(h, {
        batchId: 'b2',
        productId: 'p1',
        expiryDate: '2029-12-31',
        qtyBase: 100,
      });
      // sale-a took 10 from b1; sale-b took 2 from b1 and 8 from b2
      expect(await qtyOf(h, 'b1')).toBe(0);
      expect(await qtyOf(h, 'b2')).toBe(92);
      await voidSale(h, 'sale-b');
      expect(await qtyOf(h, 'b1')).toBe(2);
      expect(await qtyOf(h, 'b2')).toBe(100);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('not covered yet: the void cancels the open row so the next delivery is whole', async () => {
    const h = await setup();
    try {
      await sell(h, { batchId: null }, 'sale-a');
      await voidSale(h, 'sale-a');
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 100,
      });
      expect(await qtyOf(h, 'b1')).toBe(100);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('refuses a void line that points at another sale', async () => {
    const h = await setup();
    try {
      await sell(h, { batchId: null }, 'sale-a');
      await sell(h, { batchId: null }, 'sale-b');
      await expect(
        h.bus.dispatch(
          {
            type: 'sale.voided',
            payload: {
              voidId: 'v-x',
              originalSaleId: 'sale-a',
              reason: 'x',
              voidedAt: '2026-11-28T09:00:00.000Z',
              lines: [
                {
                  movementId: 'm-x',
                  originalMovementId: 'mov-sale-b',
                  batchId: null,
                  productId: 'p1',
                  qtyBase: 10,
                },
              ],
            },
          },
          h.ctx(),
        ),
      ).rejects.toBeInstanceOf(SaleValidationError);
    } finally {
      h.close();
    }
  });
});

describe('SHOULD 6: every sale lands in an open shift', () => {
  it('refuses a sale with no shift, an unknown shift or a closed shift', async () => {
    const h = await setup();
    try {
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 100,
      });
      await expect(sell(h, { batchId: 'b1', shiftId: null })).rejects.toThrow(/open shift/);
      await expect(sell(h, { batchId: 'b1', shiftId: 'nope' })).rejects.toThrow(
        /not an open shift/,
      );
      await closeShift(h, 'shift-1');
      await expect(sell(h, { batchId: 'b1' })).rejects.toThrow(/not an open shift/);
      expect(await qtyOf(h, 'b1')).toBe(100);
    } finally {
      h.close();
    }
  });
});

describe('SHOULD 7: refunds and voids across shifts', () => {
  it('a closed Z-report does not change when its sale is voided or refunded in a later shift', async () => {
    const h = await setup();
    try {
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 1000,
      });
      await sell(h, { batchId: 'b1', qty: 10, price: 1000 }, 'sale-v'); // 10,000 cash
      await sell(h, { batchId: 'b1', qty: 5, price: 1000 }, 'sale-r'); // 5,000 cash
      await closeShift(h, 'shift-1');
      const closed = await computeShiftZReport(h.db, 'shift-1');
      expect(closed.expectedCashUgx).toBe(5_000 + 15_000);

      await openShift(h, 'shift-2', 1_000);
      await voidSale(h, 'sale-v', 'shift-2');
      const lines = await h.db
        .selectFrom('sale_lines')
        .selectAll()
        .where('sale_id', '=', 'sale-r')
        .execute();
      await h.bus.dispatch(
        {
          type: 'sale.refunded',
          payload: {
            refundId: 'ref-1',
            originalSaleId: 'sale-r',
            reason: 'returned',
            createdAt: '2026-11-28T10:00:00.000Z',
            shiftId: 'shift-2',
            lines: lines.map((l) => ({
              movementId: `mov-ref-${l.id}`,
              batchId: l.batch_id as string,
              productId: l.product_id,
              qtyBase: l.qty_base,
            })),
          },
        },
        h.ctx(),
      );

      expect(await computeShiftZReport(h.db, 'shift-1')).toEqual(closed);
      const z2 = await computeShiftZReport(h.db, 'shift-2');
      expect(z2.cashRefundsUgx).toBe(15_000);
      expect(z2.earlierShiftReversalsCount).toBe(2);
      expect(z2.expectedCashUgx).toBe(1_000 - 15_000);
      expect(await qtyOf(h, 'b1')).toBe(1000);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('a void in the same shift still nets the sale out, with no extra cash out', async () => {
    const h = await setup();
    try {
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 100,
      });
      await sell(h, { batchId: 'b1', qty: 10, price: 1000 }, 'sale-v');
      await voidSale(h, 'sale-v', 'shift-1');
      const z = await computeShiftZReport(h.db, 'shift-1');
      expect(z.voidedSalesCount).toBe(1);
      expect(z.cashRefundsUgx).toBe(0);
      expect(z.expectedCashUgx).toBe(5_000);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('a void or refund must name an open shift when it names one; old ops without it still work', async () => {
    const h = await setup();
    try {
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 100,
      });
      await sell(h, { batchId: 'b1' }, 'sale-a');
      await sell(h, { batchId: 'b1' }, 'sale-b');
      await expect(voidSale(h, 'sale-a', 'nope')).rejects.toThrow(/not an open shift/);
      await voidSale(h, 'sale-b', null); // no shift named, but the sale's own shift is still open
      expect((await computeShiftZReport(h.db, 'shift-1')).voidedSalesCount).toBe(1);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });
});

describe('SHOULD 7 (review): a reversal of a closed-shift sale must name an open shift', () => {
  it('rejects a void or refund with no shiftId once the sale shift is closed', async () => {
    const h = await setup();
    try {
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 100,
      });
      await sell(h, { batchId: 'b1', qty: 10, price: 1000 }, 'sale-a');
      await sell(h, { batchId: 'b1', qty: 5, price: 1000 }, 'sale-b');
      await closeShift(h, 'shift-1');
      const closed = await computeShiftZReport(h.db, 'shift-1');
      await expect(voidSale(h, 'sale-a', null)).rejects.toThrow(/closed shift/);
      const lines = await h.db
        .selectFrom('sale_lines')
        .selectAll()
        .where('sale_id', '=', 'sale-b')
        .execute();
      await expect(
        h.bus.dispatch(
          {
            type: 'sale.refunded',
            payload: {
              refundId: 'ref-x',
              originalSaleId: 'sale-b',
              reason: 'returned',
              createdAt: '2026-11-28T10:00:00.000Z',
              lines: lines.map((l) => ({
                movementId: `mov-ref-${l.id}`,
                batchId: l.batch_id as string,
                productId: l.product_id,
                qtyBase: l.qty_base,
              })),
            },
          },
          h.ctx(),
        ),
      ).rejects.toThrow(/closed shift/);
      expect(await computeShiftZReport(h.db, 'shift-1')).toEqual(closed);
      // naming an open shift is the way through
      await openShift(h, 'shift-2');
      await voidSale(h, 'sale-a', 'shift-2');
      expect(await computeShiftZReport(h.db, 'shift-1')).toEqual(closed);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });
});

describe('SHOULD 8: cash taken on wholesale receivables', () => {
  async function creditInvoice(h: TestHarness): Promise<void> {
    await h.bus.dispatch(
      {
        type: 'customer.upserted',
        payload: { customerId: 'c1', fields: { name: 'Acme', type: 'pharmacy' } },
      },
      h.ctx(),
    );
    await h.bus.dispatch(
      {
        type: 'wholesale.invoice_issued',
        payload: {
          documentId: 'doc-1',
          saleId: 'sale-w1',
          number: 'INV-T1-1',
          deliveryNoteNo: 'DN-T1-1',
          customerId: 'c1',
          customerName: 'Acme',
          cashierId: 'usr-clerk',
          shiftId: null,
          subtotalUgx: 30_000,
          discountUgx: 0,
          taxUgx: 0,
          totalUgx: 30_000,
          createdAt: '2026-11-28T08:00:00.000Z',
          dueDate: '2026-12-28',
          lines: [
            {
              lineId: 'ln-w1',
              productId: 'p1',
              batchId: 'b1',
              batchNo: 'B1',
              expiryDate: '2028-12-31',
              movementId: 'mov-w1',
              unitLevel: 'tablet',
              qty: 100,
              qtyBase: 100,
              unitPriceUgx: 300,
              discountUgx: 0,
              costBaseUgx: 200,
            },
          ],
          payments: [],
          creditUgx: 30_000,
        },
      },
      h.ctx(),
    );
  }

  const pay = (h: TestHarness, extra: Record<string, unknown>) =>
    h.bus.dispatch(
      {
        type: 'wholesale.payment_received',
        payload: {
          paymentId: id('wpay'),
          customerId: 'c1',
          method: 'cash',
          amountUgx: 12_000,
          receivedAt: '2026-11-28T11:00:00.000Z',
          allocations: [{ documentId: 'doc-1', amountUgx: 12_000 }],
          ...extra,
        },
      },
      h.ctx(),
    );

  it('needs an open shift for cash, and adds it to that shift’s expected cash', async () => {
    const h = await setup();
    try {
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 1000,
      });
      await creditInvoice(h);
      await expect(pay(h, {})).rejects.toThrow(/open shift/);
      await expect(pay(h, { shiftId: 'nope' })).rejects.toThrow(/not an open shift/);
      await pay(h, { shiftId: 'shift-1' });
      const z = await computeShiftZReport(h.db, 'shift-1');
      expect(z.wholesaleCashReceivedUgx).toBe(12_000);
      expect(z.expectedCashUgx).toBe(5_000 + 12_000);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('item 9: a return numbered AUTO gets its credit note number inside the dispatch, never twice the same', async () => {
    const h = await setup();
    try {
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 1000,
      });
      await creditInvoice(h);
      const ret = (n: string) =>
        h.bus.dispatch(
          {
            type: 'wholesale.return_posted',
            payload: {
              creditNoteId: `cn-${n}`,
              number: AUTO_DOCUMENT_NUMBER,
              originalDocumentId: 'doc-1',
              customerId: 'c1',
              reason: 'Wrong item',
              createdAt: '2026-11-28T10:00:00.000Z',
              cashRefundUgx: 0,
              lines: [
                {
                  lineId: `rl-${n}`,
                  originalLineId: 'ln-w1',
                  quarantineBatchId: `qb-${n}`,
                  movementId: `mov-ret-${n}`,
                  unitLevel: 'tablet',
                  qty: 10,
                  qtyBase: 10,
                  creditUgx: 3_000,
                },
              ],
            },
          },
          h.ctx(),
        );
      const [a, b] = await Promise.all([ret('a'), ret('b')]);
      expect(a.payload.number).toMatch(/^CN-.+-000001$/);
      expect(b.payload.number).toMatch(/^CN-.+-000002$/);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('a sale numbered AUTO gets its receipt number inside the dispatch, and the next one follows on', async () => {
    const h = await setup();
    try {
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 1000,
      });
      const auto = () =>
        h.bus.dispatch(
          {
            type: 'sale.completed',
            payload: { ...salePayload({ batchId: 'b1' }), number: AUTO_DOCUMENT_NUMBER },
          },
          h.ctx(),
        );
      const [a, b] = await Promise.all([auto(), auto()]);
      expect(a.payload.number).toMatch(/^RCP-.+-000001$/);
      expect(b.payload.number).toMatch(/^RCP-.+-000002$/);
      // the stored op carries the real number, so replay gives the same sales rows
      const stored = await h.db.selectFrom('sales').select('number').orderBy('number').execute();
      expect(stored.map((r) => r.number)).toEqual([a.payload.number, b.payload.number]);

      // the next AUTO number still follows on
      expect((await auto()).payload.number).toMatch(/^RCP-.+-000003$/);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('mobile money needs no shift and never touches the drawer', async () => {
    const h = await setup();
    try {
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 1000,
      });
      await creditInvoice(h);
      await pay(h, { method: 'momo_mtn' });
      expect((await computeShiftZReport(h.db, 'shift-1')).expectedCashUgx).toBe(5_000);
    } finally {
      h.close();
    }
  });
});

describe('SHOULD 12 and NIT 13: discounts and change', () => {
  it('refuses a line discount larger than the line, and non-cash payments above the total', async () => {
    const h = await setup();
    try {
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 100,
      });
      // two lines: the first is discounted by more than it costs, the second hides it in the total
      const bad = salePayload({ batchId: 'b1', qty: 10, price: 400 });
      bad.lines.push({
        ...(bad.lines[0] as (typeof bad.lines)[number]),
        lineId: 'ln-small',
        movementId: 'mov-small',
        qty: 2,
        qtyBase: 2,
        discountUgx: 1_000,
      });
      bad.subtotalUgx = 4_800;
      bad.discountUgx = 1_000;
      bad.totalUgx = 3_800;
      bad.payments = [{ paymentId: 'p', method: 'cash', amountUgx: 3_800 }];
      await expect(
        h.bus.dispatch({ type: 'sale.completed', payload: bad }, h.ctx()),
      ).rejects.toThrow(/more than the line total/);
      await expect(
        sell(h, {
          batchId: 'b1',
          qty: 10,
          payments: [
            { method: 'momo_mtn', amountUgx: 5_000 },
            { method: 'cash', amountUgx: 1_000 },
          ],
        }),
      ).rejects.toThrow(/Non-cash payments/);
      // cash change is fine; momo exactly the total is fine
      await sell(h, { batchId: 'b1', qty: 10, payments: [{ method: 'cash', amountUgx: 5_000 }] });
      await sell(h, {
        batchId: 'b1',
        qty: 10,
        payments: [{ method: 'momo_mtn', amountUgx: 4_000 }],
      });
      const z = await computeShiftZReport(h.db, 'shift-1');
      expect(z.paymentsByMethod.cash).toBe(4_000);
      expect(z.expectedCashUgx).toBe(9_000);
    } finally {
      h.close();
    }
  });
});

describe('SHOULD 5: a batch cannot be oversold without the negative-stock approval', () => {
  it('rejects a batched line above the batch stock (a stale parked cart), allows it with approval', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p1');
      await openShift(h, 'shift-1');
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 6,
      });
      // bootstrap ledger (no users): allowed through like every other op
      await sell(h, { batchId: 'b1', qty: 5 });
      expect(await qtyOf(h, 'b1')).toBe(1);

      // a ledger with users: the actor needs stock.negative_override (or an approver who has it)
      const { buildUserCreatedPayload } = await import('./auth.js');
      const fast = { N: 2 ** 10, r: 8, p: 1 };
      const mk = (userId: string, role: 'owner' | 'cashier', pin: string) =>
        buildUserCreatedPayload(
          {
            userId,
            displayName: userId,
            role,
            pin,
            password: role === 'owner' ? 'password-123' : null,
            createdAt: '2026-11-28T00:00:00.000Z',
          },
          { pin: fast, password: fast },
        );
      await h.bus.dispatch(
        { type: 'user.created', payload: await mk('usr-owner', 'owner', '1111') },
        h.ctx({ actorUserId: 'x' }),
      );
      await h.bus.dispatch(
        { type: 'user.created', payload: await mk('usr-cash', 'cashier', '2222') },
        h.ctx({ actorUserId: 'usr-owner' }),
      );
      const as = (extra: object) => h.ctx({ actorUserId: 'usr-cash', ...extra });
      const payload = salePayload({ batchId: 'b1', qty: 5 }, 'sale-over');
      payload.cashierId = 'usr-cash';
      await expect(h.bus.dispatch({ type: 'sale.completed', payload }, as({}))).rejects.toThrow(
        /negative-stock approval/,
      );
      await h.bus.dispatch(
        { type: 'sale.completed', payload },
        as({ approverUserId: 'usr-owner' }),
      );
      expect(await qtyOf(h, 'b1')).toBe(-4);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });
});

describe('item 10: pro-rated pack price across a batch boundary', () => {
  const total = (pieces: ReturnType<typeof priceSplitPieces>) =>
    pieces.flat().reduce((a, s) => a + s.qty * s.unitPriceUgx, 0);

  it('keeps whole packs at the pack price', () => {
    const r = priceSplitPieces({ packBaseQty: 100, packPriceUgx: 30_000, piecesBase: [200, 100] });
    expect(r).toEqual([
      [{ unit: 'requested', qty: 2, qtyBase: 200, unitPriceUgx: 30_000 }],
      [{ unit: 'requested', qty: 1, qtyBase: 100, unitPriceUgx: 30_000 }],
    ]);
  });

  it('one pack over two batches costs the pack price, not 100 loose tablets', () => {
    const r = priceSplitPieces({ packBaseQty: 100, packPriceUgx: 30_000, piecesBase: [60, 40] });
    expect(total(r)).toBe(30_000);
    expect(r.flat().every((s) => s.unitPriceUgx === 300)).toBe(true);
  });

  it('shares an uneven pack price by largest remainder and always adds up exactly', () => {
    for (const [pack, price, pieces] of [
      [30, 10_000, [7, 23]],
      [30, 10_000, [20, 10]],
      [10, 1_234, [3, 3, 4]],
      [100, 30_001, [33, 33, 134, 100]],
      [12, 5_000, [5, 12, 7]],
    ] as [number, number, number[]][]) {
      const r = priceSplitPieces({ packBaseQty: pack, packPriceUgx: price, piecesBase: pieces });
      const packs = pieces.reduce((a, b) => a + b, 0) / pack;
      expect(total(r)).toBe(Math.round(packs) * price);
      for (const seg of r.flat()) {
        expect(Number.isInteger(seg.unitPriceUgx)).toBe(true);
        expect(Number.isInteger(seg.qty)).toBe(true);
      }
      r.forEach((segments, i) => {
        expect(segments.reduce((a, s) => a + s.qtyBase, 0)).toBe(pieces[i]);
        expect(segments.length).toBeLessThanOrEqual(2);
      });
    }
  });

  it('rejects pieces that are not whole packs in total', () => {
    expect(() =>
      priceSplitPieces({ packBaseQty: 10, packPriceUgx: 100, piecesBase: [3, 3] }),
    ).toThrow();
  });
});

describe('migration 4: shift_cash_events', () => {
  it('upgrades a version-3 ledger by replaying its ops, and a void without a shift leaves no row', async () => {
    const h = await setup();
    try {
      const { sql } = await import('kysely');
      const { LATEST_SCHEMA_VERSION, runLedgerMigrations } = await import('@dawa/db');
      await receiveBatch(h, {
        batchId: 'b1',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 100,
      });
      await sell(h, { batchId: 'b1' }, 'sale-a');
      await sell(h, { batchId: 'b1' }, 'sale-b');
      await voidSale(h, 'sale-b', null); // written before the field existed
      await closeShift(h, 'shift-1'); // one open shift per device
      await openShift(h, 'shift-2');
      await voidSale(h, 'sale-a', 'shift-2');
      const before = await projectionSnapshot(h);
      expect(before.cashEvents).toHaveLength(1);

      await sql`DROP TABLE shift_cash_events`.execute(h.db);
      await sql`PRAGMA user_version = 3`.execute(h.db);
      await expect(runLedgerMigrations(h.db)).rejects.toThrow(/rebuild/);
      const r = await runLedgerMigrations(h.db, {
        rebuild: async (d) => void (await rebuildProjections(d)),
      });
      expect(r.to).toBe(LATEST_SCHEMA_VERSION); // 4 and every later step
      expect(r.applied[0]).toMatch(/^4:/);
      expect(await projectionSnapshot(h)).toEqual(before);
    } finally {
      h.close();
    }
  });
});

describe('one open shift per device (final review B round 2)', () => {
  it('refuses a second shift on the same device until the first is closed', async () => {
    const h = await setupHarness();
    await openShift(h, id('shift'), 50_000);
    await expect(openShift(h, id('shift'), 50_000)).rejects.toThrow(SaleValidationError);
    await expect(openShift(h, id('shift'), 50_000)).rejects.toThrow(/already open/);
    const open = await h.db
      .selectFrom('shifts')
      .select('id')
      .where('status', '=', 'open')
      .execute();
    expect(open).toHaveLength(1);
  });

  it('refuses to open a shift with the id of an existing one, closed or not', async () => {
    const h = await setupHarness();
    const first = id('shift');
    await openShift(h, first);
    await expect(openShift(h, first)).rejects.toThrow(/already exists/);
    await closeShift(h, first);
    await expect(openShift(h, first)).rejects.toThrow(/already exists/);
    const rows = await h.db.selectFrom('shifts').select('id').execute();
    expect(rows).toHaveLength(1);
    const ops = await h.db
      .selectFrom('ops')
      .select('id')
      .where('type', '=', 'shift.opened')
      .execute();
    expect(ops).toHaveLength(1); // nothing was logged for the refused ones
  });

  it('allows a new shift after the first is closed, and one open shift on another device', async () => {
    const h = await setupHarness();
    const first = id('shift');
    await openShift(h, first);
    await closeShift(h, first);
    await openShift(h, id('shift'));
    // a shift that another device opened (it arrives through sync) does not block this one
    await h.db
      .insertInto('shifts')
      .values({
        id: id('shift-remote'),
        branch_id: 'br-main',
        device_id: 'dev-other',
        user_id: 'usr-clerk',
        opened_at: '2026-11-28T06:00:00.000Z',
        closed_at: null,
        opening_float: 0,
        counted_cash: null,
        expected_cash: null,
        status: 'open',
      })
      .execute();
    const open = await h.db
      .selectFrom('shifts')
      .select('id')
      .where('status', '=', 'open')
      .execute();
    expect(open).toHaveLength(2);
  });
});
