import { describe, expect, it } from 'vitest';
import { buildUserCreatedPayload } from './auth.js';
import { PermissionDeniedError } from './authorization.js';
import { rebuildProjections } from './projections.js';
import {
  ageingBucket,
  dailySalesSummary,
  dayCloseReport,
  expiryLossesReport,
  expiryRiskBatches,
  expiryRiskReport,
  moversReport,
  negativeStockReport,
  ratioBps,
  readDashboardAccess,
  receivablesAgeingReport,
  receivablesAgeingTotals,
  salesReport,
  salesTrendReport,
  stockValuationReport,
  supplierPriceHistory,
  supplierPriceReport,
  rangeBounds,
  kampalaDayStartIso,
  resolveReportAccess,
  topSalesProductsReport,
} from './reports/index.js';
import { runLedgerMigrations } from '@dawa/db';
import { sql } from 'kysely';
import { addProduct, setupHarness, type TestHarness } from './test-harness.js';
import { allOps } from './sync-sim.testkit.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };

const at = (iso: string): number => Date.parse(iso);

/** Dispatch one command with the op clock set to `iso` (the ledger is seeded in time order). */
async function dispatchAt(
  h: TestHarness,
  iso: string,
  actor: string,
  command: Parameters<TestHarness['bus']['dispatch']>[0],
  extra: Parameters<TestHarness['ctx']>[0] = {},
  till?: Till,
): Promise<void> {
  const lane = till ?? h;
  await lane.bus.dispatch(command, lane.ctx({ nowMs: at(iso), actorUserId: actor, ...extra }));
}

/** A second till on the same ledger: a pharmacy with two shifts open at once has two devices. */
type Till = Pick<TestHarness, 'bus' | 'ctx'>;

async function receive(
  h: TestHarness,
  b: {
    id: string;
    productId: string;
    cost: number;
    qty: number;
    expiry: string;
    supplier: string;
    at: string;
    batchNo?: string;
    grnId?: string;
  },
): Promise<void> {
  await dispatchAt(h, b.at, 'usr-stock', {
    type: 'batch.received',
    payload: {
      batchId: b.id,
      productId: b.productId,
      batchNo: b.batchNo ?? b.id.toUpperCase(),
      expiryDate: b.expiry,
      costPerBaseUnit: b.cost,
      receivedAt: b.at,
      qtyBase: b.qty,
      movementId: `mov-rcv-${b.id}`,
      supplierId: b.supplier,
    },
  });
}

/**
 * A sale needs an open shift on the till (final review A). Sales that are not about a shift's cash
 * go through this "technical" shift, dated in August: it is closed again once the seed is done and
 * lies outside every report range, so the day-close Z-report assertions about sh1 are unchanged.
 */
const TECH_SHIFT = 'sh0';
const openTechShift = (h: TestHarness): Promise<void> =>
  dispatchAt(h, '2026-08-01T07:00:00Z', 'usr-a', {
    type: 'shift.opened',
    payload: {
      shiftId: TECH_SHIFT,
      userId: 'usr-a',
      openingFloatUgx: 0,
      openedAt: '2026-08-01T07:00:00Z',
    },
  });

interface SaleSpec {
  id: string;
  at: string;
  cashier: string;
  productId: string;
  batchId: string;
  unit: 'tablet' | 'box';
  qty: number;
  price: number;
  discount?: number;
  cost: number;
  method?: 'cash' | 'momo_mtn';
  tendered?: number;
  shiftId?: string;
  till?: Till;
}

async function sell(h: TestHarness, s: SaleSpec): Promise<void> {
  const base = s.unit === 'box' ? s.qty * 100 : s.qty;
  const subtotal = s.qty * s.price;
  const discount = s.discount ?? 0;
  const total = subtotal - discount;
  await dispatchAt(
    h,
    s.at,
    s.cashier,
    {
      type: 'sale.completed',
      payload: {
        saleId: `sale-${s.id}`,
        number: `RCP-T-${s.id}`,
        channel: 'retail',
        cashierId: s.cashier,
        shiftId: s.shiftId ?? TECH_SHIFT,
        subtotalUgx: subtotal,
        discountUgx: discount,
        taxUgx: 0,
        totalUgx: total,
        roundingUgx: 0,
        createdAt: s.at,
        lines: [
          {
            lineId: `ln-${s.id}`,
            movementId: `mov-${s.id}`,
            productId: s.productId,
            batchId: s.batchId,
            unitLevel: s.unit,
            qty: s.qty,
            qtyBase: base,
            unitPriceUgx: s.price,
            discountUgx: discount,
            costBaseUgx: s.cost,
          },
        ],
        payments: [
          {
            paymentId: `pay-${s.id}`,
            method: s.method ?? 'cash',
            amountUgx: s.tendered ?? total,
          },
        ],
      },
    },
    {},
    s.till,
  );
}

function wholesaleInvoice(o: {
  id: string;
  at: string;
  customerId: string;
  customerName: string;
  batchId: string;
  productId: string;
  qty: number;
  price: number;
  cost: number;
  dueDate: string;
  creditUgx: number;
}) {
  const total = o.qty * o.price;
  return {
    documentId: `doc-${o.id}`,
    saleId: `sale-${o.id}`,
    number: `INV-T-${o.id}`,
    deliveryNoteNo: `DN-T-${o.id}`,
    customerId: o.customerId,
    customerName: o.customerName,
    cashierId: 'usr-clerk',
    subtotalUgx: total,
    discountUgx: 0,
    taxUgx: 0,
    totalUgx: total,
    createdAt: o.at,
    dueDate: o.dueDate,
    lines: [
      {
        lineId: `ln-${o.id}`,
        productId: o.productId,
        batchId: o.batchId,
        batchNo: o.batchId.toUpperCase(),
        expiryDate: '2027-06-30',
        movementId: `mov-${o.id}`,
        unitLevel: 'box',
        qty: o.qty,
        qtyBase: o.qty * 100,
        unitPriceUgx: o.price,
        discountUgx: 0,
        costBaseUgx: o.cost,
      },
    ],
    payments:
      total - o.creditUgx > 0
        ? [{ paymentId: `pay-${o.id}`, method: 'cash' as const, amountUgx: total - o.creditUgx }]
        : [],
    creditUgx: o.creditUgx,
  };
}

/**
 * Seeded pharmacy used by the report maths tests. Everything is dispatched in time order so the
 * op clock equals the business time. Kampala is UTC+3, so S2 (22:00Z) belongs to the NEXT day.
 *
 *   p1 Paracetamol (Analgesic): b1 cost 200 x1000 exp 2027-01-15 · b2 cost 250 x500 exp 2027-06-30
 *   p2 Amoxicillin (Antibiotic): b3 cost 100 x2000 exp 2026-12-15 · b4 cost 120 x100 exp 2026-10-31
 *   p3 Cough syrup (no class): b5 cost 100 x50, never sold (dead stock)
 */
async function seed(): Promise<TestHarness> {
  const h = await setupHarness();
  await addProduct(h, 'p1', { brandName: 'Paracetamol', therapeuticClass: 'Analgesic' });
  await addProduct(h, 'p2', { brandName: 'Amoxicillin', therapeuticClass: 'Antibiotic' });
  await addProduct(h, 'p3', { brandName: 'Cough syrup' });
  for (const [id, name] of [
    ['s1', 'Kampala Pharma'],
    ['s2', 'Nile Wholesalers'],
  ] as const) {
    await dispatchAt(h, '2026-08-01T07:00:00Z', 'usr-stock', {
      type: 'supplier.upserted',
      payload: { supplierId: id, fields: { name, returnPolicyMonths: id === 's1' ? 3 : null } },
    });
  }
  await dispatchAt(h, '2026-08-01T07:00:00Z', 'usr-clerk', {
    type: 'customer.upserted',
    payload: {
      customerId: 'c1',
      createdAt: '2026-08-01T07:00:00Z',
      fields: { name: 'Acme Pharmacy', type: 'pharmacy' },
    },
  });
  await dispatchAt(h, '2026-08-01T07:00:00Z', 'usr-clerk', {
    type: 'customer.upserted',
    payload: {
      customerId: 'c2',
      createdAt: '2026-08-01T07:00:00Z',
      fields: { name: 'Bukoto Clinic', type: 'clinic' },
    },
  });

  // Receipts: p1 from s1 gets dearer (200 -> 250); p2 from s2.
  await receive(h, {
    id: 'b1',
    productId: 'p1',
    cost: 200,
    qty: 1000,
    expiry: '2027-01-15',
    supplier: 's1',
    at: '2026-09-01T07:00:00Z',
  });
  await receive(h, {
    id: 'b3',
    productId: 'p2',
    cost: 100,
    qty: 2000,
    expiry: '2026-12-15',
    supplier: 's2',
    at: '2026-09-01T08:00:00Z',
  });
  await receive(h, {
    id: 'b4',
    productId: 'p2',
    cost: 120,
    qty: 100,
    expiry: '2026-10-31',
    supplier: 's2',
    at: '2026-09-01T09:00:00Z',
  });
  await receive(h, {
    id: 'b2',
    productId: 'p1',
    cost: 250,
    qty: 500,
    expiry: '2027-06-30',
    supplier: 's1',
    at: '2026-10-15T07:00:00Z',
  });
  await receive(h, {
    id: 'b5',
    productId: 'p3',
    cost: 100,
    qty: 50,
    expiry: '2027-03-31',
    supplier: 's2',
    at: '2026-10-16T07:00:00Z',
  });

  // Write-offs: b4 expired (100 units, cost 12000); 30 damaged from b3 (cost 3000).
  await dispatchAt(h, '2026-11-20T08:00:00Z', 'usr-stock', {
    type: 'stock.moved',
    payload: {
      movementId: 'mov-wo-1',
      batchId: 'b4',
      productId: 'p2',
      qtyBase: -100,
      movementType: 'expire_writeoff',
      reason: 'expired',
    },
  });
  await dispatchAt(h, '2026-11-25T08:00:00Z', 'usr-stock', {
    type: 'stock.moved',
    payload: {
      movementId: 'mov-wo-2',
      batchId: 'b3',
      productId: 'p2',
      qtyBase: -30,
      movementType: 'damage',
      reason: 'water',
    },
  });

  await openTechShift(h);

  // A shift on 2026-11-27 with a 50,000 float.
  // (the second till of the pharmacy: one device holds one open shift, the technical one above)
  const till2 = await h.secondDevice();
  await dispatchAt(
    h,
    '2026-11-27T05:00:00Z',
    'usr-a',
    {
      type: 'shift.opened',
      payload: {
        shiftId: 'sh1',
        userId: 'usr-a',
        openingFloatUgx: 50_000,
        openedAt: '2026-11-27T05:00:00Z',
      },
    },
    {},
    till2,
  );

  // S1: 26 Nov 13:00 Kampala. 10 tablets @400, 100 off. Pays 4,000 cash (100 change).
  await sell(h, {
    id: 'S1',
    at: '2026-11-26T10:00:00Z',
    cashier: 'usr-a',
    productId: 'p1',
    batchId: 'b1',
    unit: 'tablet',
    qty: 10,
    price: 400,
    discount: 100,
    cost: 200,
    tendered: 4000,
  });
  // S2: 22:00Z on the 26th is 01:00 on the 27th in Kampala.
  await sell(h, {
    id: 'S2',
    at: '2026-11-26T22:00:00Z',
    cashier: 'usr-b',
    productId: 'p2',
    batchId: 'b3',
    unit: 'tablet',
    qty: 20,
    price: 400,
    cost: 100,
    method: 'momo_mtn',
  });
  // S3: 2 boxes on shift sh1.
  await sell(h, {
    id: 'S3',
    at: '2026-11-27T09:00:00Z',
    cashier: 'usr-a',
    productId: 'p1',
    batchId: 'b1',
    unit: 'box',
    qty: 2,
    price: 30_000,
    cost: 200,
    shiftId: 'sh1',
    till: till2,
  });
  // S4: sold then voided by usr-b. S5: sold then refunded by usr-a.
  await sell(h, {
    id: 'S4',
    at: '2026-11-27T11:00:00Z',
    cashier: 'usr-a',
    productId: 'p1',
    batchId: 'b2',
    unit: 'tablet',
    qty: 5,
    price: 400,
    cost: 250,
  });
  await dispatchAt(h, '2026-11-27T11:05:00Z', 'usr-b', {
    type: 'sale.voided',
    payload: {
      voidId: 'void-S4',
      originalSaleId: 'sale-S4',
      reason: 'Wrong item',
      voidedAt: '2026-11-27T11:05:00Z',
      lines: [{ movementId: 'mov-void-S4', batchId: 'b2', productId: 'p1', qtyBase: 5 }],
    },
  });
  await sell(h, {
    id: 'S5',
    at: '2026-11-27T12:00:00Z',
    cashier: 'usr-b',
    productId: 'p2',
    batchId: 'b3',
    unit: 'tablet',
    qty: 10,
    price: 400,
    cost: 100,
  });
  await dispatchAt(h, '2026-11-27T12:30:00Z', 'usr-a', {
    type: 'sale.refunded',
    payload: {
      refundId: 'ref-S5',
      originalSaleId: 'sale-S5',
      reason: 'Changed mind',
      createdAt: '2026-11-27T12:30:00Z',
      lines: [{ movementId: 'mov-ref-S5', batchId: 'b3', productId: 'p2', qtyBase: 10 }],
    },
  });

  // Wholesale invoices (all on credit), one return, one part payment.
  await dispatchAt(h, '2026-11-27T08:00:00Z', 'usr-clerk', {
    type: 'wholesale.invoice_issued',
    payload: wholesaleInvoice({
      id: 'W1',
      at: '2026-11-27T08:00:00Z',
      customerId: 'c1',
      customerName: 'Acme Pharmacy',
      batchId: 'b2',
      productId: 'p1',
      qty: 2,
      price: 28_000,
      cost: 250,
      dueDate: '2026-10-20',
      creditUgx: 56_000,
    }),
  });
  await dispatchAt(h, '2026-11-27T08:30:00Z', 'usr-clerk', {
    type: 'wholesale.invoice_issued',
    payload: wholesaleInvoice({
      id: 'W2',
      at: '2026-11-27T08:30:00Z',
      customerId: 'c1',
      customerName: 'Acme Pharmacy',
      batchId: 'b2',
      productId: 'p1',
      qty: 1,
      price: 30_000,
      cost: 250,
      dueDate: '2026-11-20',
      creditUgx: 30_000,
    }),
  });
  await dispatchAt(h, '2026-11-27T08:45:00Z', 'usr-clerk', {
    type: 'wholesale.invoice_issued',
    payload: wholesaleInvoice({
      id: 'W3',
      at: '2026-11-27T08:45:00Z',
      customerId: 'c2',
      customerName: 'Bukoto Clinic',
      batchId: 'b2',
      productId: 'p1',
      qty: 1,
      price: 30_000,
      cost: 250,
      dueDate: '2026-12-20',
      creditUgx: 30_000,
    }),
  });
  await dispatchAt(h, '2026-11-27T12:00:00Z', 'usr-clerk', {
    type: 'wholesale.return_posted',
    payload: {
      creditNoteId: 'cn-R1',
      number: 'CN-T-R1',
      originalDocumentId: 'doc-W1',
      customerId: 'c1',
      reason: 'Wrong strength',
      createdAt: '2026-11-27T12:00:00Z',
      cashRefundUgx: 0,
      lines: [
        {
          lineId: 'rl-R1',
          originalLineId: 'ln-W1',
          quarantineBatchId: 'qb-R1',
          movementId: 'mov-ret-R1',
          unitLevel: 'box',
          qty: 1,
          qtyBase: 100,
          creditUgx: 28_000,
        },
      ],
    },
  });
  await dispatchAt(h, '2026-11-27T14:00:00Z', 'usr-clerk', {
    type: 'wholesale.payment_received',
    payload: {
      paymentId: 'rcpt-1',
      customerId: 'c1',
      method: 'momo_mtn',
      amountUgx: 10_000,
      receivedAt: '2026-11-27T14:00:00Z',
      allocations: [{ documentId: 'doc-W2', amountUgx: 10_000 }],
    },
  });
  await dispatchAt(
    h,
    '2026-11-27T17:00:00Z',
    'usr-a',
    {
      type: 'shift.closed',
      payload: {
        shiftId: 'sh1',
        closedAt: '2026-11-27T17:00:00Z',
        countedCashUgx: 109_000,
        expectedCashUgx: 110_000,
      },
    },
    {},
    till2,
  );
  // The technical shift ends in August: no report range or Z-report sees it.
  await dispatchAt(h, '2026-11-27T17:30:00Z', 'usr-a', {
    type: 'shift.closed',
    payload: {
      shiftId: TECH_SHIFT,
      closedAt: '2026-08-01T18:00:00Z',
      countedCashUgx: 0,
      expectedCashUgx: 0,
    },
  });
  return h;
}

const RANGE = { fromDay: '2026-11-26', toDay: '2026-11-27' };

/** Fixed clock for the "not before today" rule of the as-at reports (2026-11-28, Kampala). */
const AS_AT_NOW = Date.UTC(2026, 10, 28, 9, 0);

describe('M13 report maths on a seeded pharmacy', () => {
  it('buckets by Kampala day, not UTC, and reports batch-cost gross profit', async () => {
    const h = await seed();
    try {
      const r = await salesReport(h.db, { ...RANGE, groupBy: 'day' });
      // Voided S4 and refunded S5 net to nothing and are not listed.
      expect(r.rows.map((x) => [x.key, x.revenueUgx, x.costUgx, x.profitUgx])).toEqual([
        ['2026-11-26', 3_900, 2_000, 1_900],
        // S2 8,000 + S3 60,000 + W1 56,000 + W2 30,000 + W3 30,000 - R1 28,000.
        ['2026-11-27', 156_000, 117_000, 39_000],
      ]);
      expect(r.totals).toMatchObject({
        salesCount: 6,
        revenueUgx: 159_900,
        costUgx: 119_000,
        profitUgx: 40_900,
      });
      expect(r.totals.marginBps).toBe(ratioBps(40_900, 159_900));
      expect(r.costsHidden).toBe(false);
      expect(Number.isInteger(r.totals.marginBps)).toBe(true);
    } finally {
      h.close();
    }
  });

  it('groups by product, category, staff and channel and every grouping adds up to the total', async () => {
    const h = await seed();
    try {
      for (const groupBy of ['product', 'category', 'staff', 'channel'] as const) {
        const r = await salesReport(h.db, { ...RANGE, groupBy });
        expect(r.rows.reduce((a, x) => a + x.revenueUgx, 0)).toBe(r.totals.revenueUgx);
        expect(r.rows.reduce((a, x) => a + (x.costUgx ?? 0), 0)).toBe(r.totals.costUgx);
      }
      const byCat = await salesReport(h.db, { ...RANGE, groupBy: 'category' });
      expect(byCat.rows.map((x) => [x.label, x.revenueUgx, x.costUgx])).toEqual([
        ['Analgesic', 151_900, 117_000],
        ['Antibiotic', 8_000, 2_000],
      ]);
      const byChannel = await salesReport(h.db, { ...RANGE, groupBy: 'channel' });
      expect(byChannel.rows.map((x) => [x.key, x.revenueUgx, x.costUgx])).toEqual([
        // retail S1 3,900 + S2 8,000 + S3 60,000; wholesale 56,000 + 30,000 + 30,000 - 28,000.
        ['wholesale', 88_000, 75_000],
        ['retail', 71_900, 44_000],
      ]);
      const byStaff = await salesReport(h.db, { ...RANGE, groupBy: 'staff' });
      // The return is credited to the cashier who made the original invoice.
      expect(byStaff.rows.find((x) => x.key === 'usr-clerk')?.revenueUgx).toBe(88_000);
      expect(byStaff.rows.find((x) => x.key === 'usr-a')?.revenueUgx).toBe(63_900);
      const wholesaleOnly = await salesReport(h.db, {
        ...RANGE,
        groupBy: 'day',
        channel: 'wholesale',
      });
      expect(wholesaleOnly.totals.revenueUgx).toBe(88_000);
      const retailOnly = await salesReport(h.db, { ...RANGE, groupBy: 'day', channel: 'retail' });
      expect(retailOnly.totals.revenueUgx).toBe(71_900);
    } finally {
      h.close();
    }
  });

  it('charts the sales facts with Kampala boundaries, empty dates and comparable prior days', async () => {
    const h = await seed();
    try {
      const args = { ...RANGE, channel: 'all', actorUserId: null, nowMs: AS_AT_NOW } as const;
      const trend = await salesTrendReport(h.db, {
        ...args,
        fromDay: '2026-11-25',
        toDay: '2026-11-28',
      });
      expect(trend.points.map((r) => [r.fromDay, r.salesCount, r.revenueUgx])).toEqual([
        ['2026-11-25', 0, 0],
        ['2026-11-26', 1, 3_900],
        ['2026-11-27', 5, 156_000],
        ['2026-11-28', 0, 0],
      ]);
      expect(trend.totals).toEqual({ salesCount: 6, revenueUgx: 159_900 });
      expect(trend.prior).toBeNull(); // Today is incomplete in Kampala.

      const lastDay = { ...args, fromDay: RANGE.toDay, channel: 'retail' } as const;
      expect(await salesTrendReport(h.db, lastDay)).toMatchObject({
        totals: { salesCount: 2, revenueUgx: 68_000 },
        prior: { fromDay: RANGE.fromDay, toDay: RANGE.fromDay, salesCount: 1, revenueUgx: 3_900 },
      });
      expect((await salesTrendReport(h.db, { ...lastDay, channel: 'wholesale' })).prior).toBeNull();
      expect(
        await salesTrendReport(h.db, { ...lastDay, fromDay: '2026-11-28', toDay: '2026-11-28' }),
      ).toEqual({
        points: [],
        totals: { salesCount: 0, revenueUgx: 0 },
        prior: null,
      });
      const long = await salesTrendReport(h.db, { ...args, fromDay: '2025-01-01' });
      expect(long.points.length).toBeLessThanOrEqual(90);
      expect(long.points[0]?.fromDay).toBe('2025-01-01');
      expect(long.points.at(-1)?.toDay).toBe(RANGE.toDay);
      expect(long.totals).toEqual(trend.totals);

      const table = await salesReport(h.db, { ...args, channel: 'wholesale', groupBy: 'product' });
      const ranked = await topSalesProductsReport(h.db, { ...args, channel: 'wholesale' });
      expect(ranked.totalUgx).toBe(table.totals.revenueUgx);
      expect(ranked.points).toEqual(
        table.rows.map(({ key, label, revenueUgx }) => ({ key, label, revenueUgx })),
      );

      await dispatchAt(h, '2026-11-28T12:00:00Z', 'usr-clerk', {
        type: 'wholesale.return_posted',
        payload: {
          creditNoteId: 'cn-R2',
          number: 'CN-T-R2',
          originalDocumentId: 'doc-W1',
          customerId: 'c1',
          reason: 'Wrong strength',
          createdAt: '2026-11-28T12:00:00Z',
          cashRefundUgx: 0,
          lines: [
            {
              lineId: 'rl-R2',
              originalLineId: 'ln-W1',
              quarantineBatchId: 'qb-R2',
              movementId: 'mov-ret-R2',
              unitLevel: 'box',
              qty: 1,
              qtyBase: 100,
              creditUgx: 28_000,
            },
          ],
        },
      });
      const returnDay = await salesTrendReport(h.db, {
        ...args,
        channel: 'wholesale',
        fromDay: '2026-11-28',
        toDay: '2026-11-28',
      });
      expect(returnDay.points).toEqual([
        {
          fromDay: '2026-11-28',
          toDay: '2026-11-28',
          salesCount: 0,
          revenueUgx: -28_000,
        },
      ]);
    } finally {
      h.close();
    }
  });

  it('summarizes one Kampala day using the sales report numbers, with optional staff rows', async () => {
    const h = await seed();
    try {
      const day = RANGE.toDay;
      const report = await salesReport(h.db, { fromDay: day, toDay: day, groupBy: 'staff' });
      const summary = await dailySalesSummary(h.db, {
        day,
        actorUserId: 'own',
        includeStaff: true,
      });
      expect(summary).toMatchObject({ salesCount: 5, revenueUgx: 156_000 });
      expect(summary.staff).toEqual(
        expect.arrayContaining(
          report.rows.map((row) => ({
            id: row.key,
            name: 'Unknown staff member',
            salesCount: row.salesCount,
            revenueUgx: row.revenueUgx,
          })),
        ),
      );
      expect(
        await dailySalesSummary(h.db, { day, actorUserId: 'own', includeStaff: false }),
      ).toEqual({
        salesCount: 5,
        revenueUgx: 156_000,
        staff: [],
      });
      expect(
        await dailySalesSummary(h.db, {
          day: '2026-11-28',
          actorUserId: 'own',
          includeStaff: true,
        }),
      ).toEqual({
        salesCount: 0,
        revenueUgx: 0,
        staff: [],
      });
    } finally {
      h.close();
    }
  });

  it('day close consolidates the shift Z-report with voids, refunds and discounts by user', async () => {
    const h = await seed();
    try {
      const z = await dayCloseReport(h.db, { day: '2026-11-27' });
      expect(z.shifts).toHaveLength(1);
      // Opening float 50,000 + S3 cash 60,000.
      expect(z.shifts[0]).toMatchObject({
        shiftId: 'sh1',
        expectedCashUgx: 110_000,
        countedCashUgx: 109_000,
        cashVarianceUgx: -1_000,
        userName: 'usr-a',
      });
      expect(z.cash).toMatchObject({
        expectedUgx: 110_000,
        countedUgx: 109_000,
        varianceUgx: -1_000,
        openShifts: 0,
      });
      // S2 (8,000 momo) + S3 (60,000 cash) + three credit invoices.
      expect(z.sales.count).toBe(5);
      expect(z.sales.netUgx).toBe(8_000 + 60_000 + 56_000 + 30_000 + 30_000);
      expect(z.sales.paymentsByMethod).toMatchObject({
        cash: 60_000,
        momo_mtn: 8_000,
        credit: 116_000,
      });
      expect(z.sales.byChannel).toEqual({ retail: 2, wholesale: 3 });
      expect(z.voids).toEqual({ count: 1, totalUgx: 2_000 });
      expect(z.refunds).toEqual({ count: 1, totalUgx: 4_000 });
      const byUser = new Map(z.byUser.map((u) => [u.userId, u]));
      expect(byUser.get('usr-b')).toMatchObject({
        voidedCount: 1,
        voidedUgx: 2_000,
        refundedCount: 0,
      });
      expect(byUser.get('usr-a')).toMatchObject({
        refundedCount: 1,
        refundedUgx: 4_000,
        voidedCount: 0,
      });
      expect(z.receivedOnAccount).toEqual({ totalUgx: 10_000, byMethod: { momo_mtn: 10_000 } });
      // sh1 ran 05:00Z to 17:00Z on the 27th (08:00 to 20:00 Kampala): inside one day.
      expect(z.shifts[0]?.spansDays).toBe(false);
      // The day before has the change-giving sale and a discount, and no shift.
      const prev = await dayCloseReport(h.db, { day: '2026-11-26' });
      expect(prev.shifts).toHaveLength(0);
      expect(prev.sales.discountsUgx).toBe(100);
      expect(prev.sales.paymentsByMethod.cash).toBe(3_900);
      expect(prev.byUser[0]).toMatchObject({
        userId: 'usr-a',
        discountsUgx: 100,
        netSalesUgx: 3_900,
      });
    } finally {
      h.close();
    }
  });

  it('values stock at cost and at retail, by product and by category', async () => {
    const h = await seed();
    try {
      const v = await stockValuationReport(h.db, { asOfDay: '2026-11-28', nowMs: AS_AT_NOW });
      // p1: b1 790 + b2 (500 - 200 sold on W1..W3 = 100 + 100 + 100... see below) + qb-R1 100.
      const p1 = v.rows.find((r) => r.key === 'p1');
      const p2 = v.rows.find((r) => r.key === 'p2');
      const p3 = v.rows.find((r) => r.key === 'p3');
      // b1: 1000 - 10 - 200 = 790. b2: 500 - 5 + 5 (void) - 200 - 100 - 100 = 100. qb-R1: 100.
      expect(p1).toMatchObject({
        batches: 3,
        qtyBase: 990,
        costUgx: 790 * 200 + 100 * 250 + 100 * 250,
        retailUgx: 990 * 400,
      });
      // b3: 2000 - 30 (damage) - 20 + (10 sold, 10 refunded) = 1950; b4 written off to 0 (not listed).
      expect(p2).toMatchObject({
        batches: 1,
        qtyBase: 1_950,
        costUgx: 195_000,
        retailUgx: 780_000,
      });
      expect(p3).toMatchObject({ qtyBase: 50, costUgx: 5_000, retailUgx: 20_000 });
      expect(v.totals.costUgx).toBe((p1?.costUgx ?? 0) + 195_000 + 5_000);
      expect(v.totals.retailUgx).toBe(990 * 400 + 780_000 + 20_000);
      expect(v.totals.potentialProfitUgx).toBe(v.totals.retailUgx - (v.totals.costUgx ?? 0));
      // The returned (quarantined) batch is on hand but not sellable.
      expect(v.unsellable.blockedCostUgx).toBe(25_000);
      expect(v.unsellable.blockedRetailUgx).toBe(40_000);
      expect(v.unsellable.expiredCostUgx).toBe(0);
      const cat = await stockValuationReport(h.db, {
        groupBy: 'category',
        asOfDay: '2026-11-28',
        nowMs: AS_AT_NOW,
      });
      expect(cat.rows.map((r) => r.key).sort()).toEqual([
        'Analgesic',
        'Antibiotic',
        'Uncategorised',
      ]);
      expect(cat.totals.costUgx).toBe(v.totals.costUgx);
      // After the clock passes b3's expiry, its stock counts as expired.
      const later = await stockValuationReport(h.db, { asOfDay: '2026-12-20', nowMs: AS_AT_NOW });
      expect(later.unsellable.expiredCostUgx).toBe(195_000);
    } finally {
      h.close();
    }
  });

  it('shows expiry value at risk by month, with the batches behind each month', async () => {
    const h = await seed();
    try {
      const r = await expiryRiskReport(h.db, {
        asOfDay: '2026-11-28',
        nowMs: AS_AT_NOW,
        horizonMonths: 12,
      });
      const m = new Map(r.months.map((x) => [x.month, x]));
      expect(m.get('expired')).toMatchObject({ batches: 0, costUgx: 0, retailUgx: 0 });
      expect(m.get('2026-12')).toMatchObject({
        batches: 1,
        qtyBase: 1_950,
        costUgx: 195_000,
        retailUgx: 780_000,
      });
      expect(m.get('2027-01')).toMatchObject({
        batches: 1,
        qtyBase: 790,
        costUgx: 158_000,
        retailUgx: 316_000,
      });
      expect(m.get('2027-03')).toMatchObject({ batches: 1, qtyBase: 50, costUgx: 5_000 });
      expect(m.get('2027-06')).toMatchObject({
        batches: 2,
        qtyBase: 200,
        costUgx: 50_000,
        retailUgx: 80_000,
      });
      // Every month of the horizon is listed, even when empty.
      expect(r.months.filter((x) => /^\d/.test(x.month))).toHaveLength(12);
      const total = await stockValuationReport(h.db, { asOfDay: '2026-11-28', nowMs: AS_AT_NOW });
      expect(r.totals.costUgx).toBe(total.totals.costUgx);
      expect(r.totals.retailUgx).toBe(total.totals.retailUgx);

      const detail = await expiryRiskBatches(h.db, {
        month: '2026-12',
        asOfDay: '2026-11-28',
        nowMs: AS_AT_NOW,
      });
      expect(detail).toHaveLength(1);
      expect(detail[0]).toMatchObject({
        batchNo: 'B3',
        product: 'Amoxicillin',
        supplier: 'Nile Wholesalers',
        returnByDay: null,
      });
      const june = await expiryRiskBatches(h.db, {
        month: '2027-06',
        asOfDay: '2026-11-28',
        nowMs: AS_AT_NOW,
      });
      // s1 takes returns up to 3 months before expiry.
      expect(june.find((b) => b.batchNo === 'B2')?.returnByDay).toBe('2027-03-30');

      // Once b3's day has passed it moves to "already expired".
      const after = await expiryRiskReport(h.db, { asOfDay: '2026-12-16', nowMs: AS_AT_NOW });
      expect(after.expired).toMatchObject({ batches: 1, costUgx: 195_000 });
    } finally {
      h.close();
    }
  });

  it('finds fast movers, slow movers and dead stock', async () => {
    const h = await seed();
    try {
      const m = await moversReport(h.db, { ...RANGE, deadDays: 30, slowCoverDays: 100 });
      expect(m.fast[0]).toMatchObject({ productId: 'p1', product: 'Paracetamol' });
      expect(m.fast.map((x) => x.productId)).toEqual(['p1', 'p2']);
      // p2: 1,950 on hand, 20 sold in 2 days: 1950 * 2 / 20 = 195 days of cover.
      expect(m.slow.map((x) => x.productId)).toEqual(['p2']);
      expect(m.slow[0]?.daysOfCover).toBe(195);
      // p3 was received but never sold.
      expect(m.dead.map((x) => x.productId)).toEqual(['p3']);
      expect(m.dead[0]).toMatchObject({ onHandCostUgx: 5_000, lastSoldDay: null });
      expect(m.deadTotals).toEqual({ products: 1, costUgx: 5_000, retailUgx: 20_000 });
    } finally {
      h.close();
    }
  });

  it('ages receivables by days past due and nets credit notes and part payments', async () => {
    const h = await seed();
    try {
      const r = await receivablesAgeingReport(h.db, { asOfDay: '2026-11-28', nowMs: AS_AT_NOW });
      // W1: 56,000 - 28,000 credit = 28,000, 39 days late. W2: 30,000 - 10,000 = 20,000, 8 days late.
      // W3: 30,000 not yet due.
      const acme = r.customers.find((c) => c.customer === 'Acme Pharmacy');
      expect(acme).toMatchObject({ invoices: 2, totalUgx: 48_000 });
      expect(acme?.buckets).toEqual({
        current: 0,
        d1_30: 20_000,
        d31_60: 28_000,
        d61_90: 0,
        d90_plus: 0,
      });
      expect(r.customers.find((c) => c.customer === 'Bukoto Clinic')?.buckets.current).toBe(30_000);
      expect(r.totals.totalUgx).toBe(78_000);
      expect(r.totals.buckets).toEqual({
        current: 30_000,
        d1_30: 20_000,
        d31_60: 28_000,
        d61_90: 0,
        d90_plus: 0,
      });
      expect(r.invoices.find((i) => i.number === 'INV-T-W1')?.daysPastDue).toBe(39);
      // Later, the same money sits in an older bucket.
      const later = await receivablesAgeingReport(h.db, {
        asOfDay: '2027-03-01',
        nowMs: AS_AT_NOW,
      });
      expect(later.totals.buckets.d90_plus).toBe(48_000);
      for (const table of [r, later]) {
        expect(
          await receivablesAgeingTotals(h.db, {
            asOfDay: table.asOfDay,
            nowMs: AS_AT_NOW,
            actorUserId: null,
          }),
        ).toEqual({
          asOfDay: table.asOfDay,
          buckets: table.totals.buckets,
          totalUgx: table.totals.totalUgx,
        });
      }
      expect([0, 1, 30, 31, 60, 61, 90, 91].map(ageingBucket)).toEqual([
        'current',
        'd1_30',
        'd1_30',
        'd31_60',
        'd31_60',
        'd61_90',
        'd61_90',
        'd90_plus',
      ]);
    } finally {
      h.close();
    }
  });

  it('tracks supplier prices and flags increases', async () => {
    const h = await seed();
    try {
      const r = await supplierPriceReport(h.db, { fromDay: '2026-01-01', toDay: '2026-12-31' });
      const p1 = r.rows.find((x) => x.productId === 'p1');
      // b1 200 (Sep), b2 250 (Oct) from Kampala Pharma. Returned goods (qb-R1) are not purchases.
      expect(p1).toMatchObject({
        supplier: 'Kampala Pharma',
        receipts: 2,
        firstCostUgx: 200,
        lastCostUgx: 250,
        increases: 1,
        changeBps: 2500,
      });
      const sup = r.suppliers.find((s) => s.supplierId === 's1');
      expect(sup).toMatchObject({
        receipts: 2,
        products: 1,
        receivedUgx: 1000 * 200 + 500 * 250,
        increases: 1,
      });
      expect(sup?.increaseBps).toBe(10_000);
      const hist = await supplierPriceHistory(h.db, {
        fromDay: '2026-01-01',
        toDay: '2026-12-31',
        supplierId: 's1',
        productId: 'p1',
      });
      expect(hist.map((x) => [x.day, x.costPerBaseUgx, x.changeBps])).toEqual([
        ['2026-09-01', 200, null],
        ['2026-10-15', 250, 2500],
      ]);
      const onlyS2 = await supplierPriceReport(h.db, {
        fromDay: '2026-01-01',
        toDay: '2026-12-31',
        supplierId: 's2',
      });
      expect(onlyS2.rows.every((x) => x.supplierId === 's2')).toBe(true);
    } finally {
      h.close();
    }
  });

  it('shows expiry losses by month against cost of goods sold', async () => {
    const h = await seed();
    try {
      const r = await expiryLossesReport(h.db, { fromDay: '2026-11-01', toDay: '2026-11-30' });
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0]).toMatchObject({
        month: '2026-11',
        expiredQtyBase: 100,
        damagedQtyBase: 30,
        expiredCostUgx: 12_000,
        damagedCostUgx: 3_000,
        totalCostUgx: 15_000,
        totalRetailUgx: 130 * 400,
      });
      // Cost of goods sold in the month (before returns): S1 2,000 + S2 2,000 + S3 40,000
      // + W1 50,000 + W2 25,000 + W3 25,000.
      expect(r.rows[0]?.cogsUgx).toBe(144_000);
      expect(r.rows[0]?.lossBps).toBe(ratioBps(15_000, 144_000));
      expect(r.totals.totalCostUgx).toBe(15_000);
    } finally {
      h.close();
    }
  });

  it('is read-only, deterministic and unchanged by rebuilding projections', async () => {
    const h = await seed();
    try {
      const run = async () =>
        JSON.stringify([
          await salesReport(h.db, { ...RANGE, groupBy: 'product' }),
          await stockValuationReport(h.db, { asOfDay: '2026-11-28', nowMs: AS_AT_NOW }),
          await receivablesAgeingReport(h.db, { asOfDay: '2026-11-28', nowMs: AS_AT_NOW }),
          await dayCloseReport(h.db, { day: '2026-11-27' }),
        ]);
      const opsBefore = await h.db
        .selectFrom('ops')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .executeTakeFirst();
      const a = await run();
      expect(await run()).toBe(a);
      const opsAfter = await h.db
        .selectFrom('ops')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .executeTakeFirst();
      expect(opsAfter?.n).toBe(opsBefore?.n);
      await rebuildProjections(h.db);
      expect(await run()).toBe(a);
    } finally {
      h.close();
    }
  });

  it('rejects bad dates and works across the Kampala day boundary', () => {
    expect(kampalaDayStartIso('2026-11-27')).toBe('2026-11-26T21:00:00.000Z');
    expect(() => rangeBounds({ fromDay: '2026-11-28', toDay: '2026-11-27' })).toThrow(/after/);
    expect(() => rangeBounds({ fromDay: '2026-13-01', toDay: '2026-13-02' })).toThrow(/Invalid/);
    expect(ratioBps(1, 3)).toBe(3333);
    expect(ratioBps(1, 0)).toBeNull();
  });
});

describe('M13 negative-stock variance', () => {
  it('lists unreconciled no-stock sales, drops voided ones and clears on the next delivery', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'pn', { brandName: 'Zinc' });
      await openTechShift(h);
      const noStock = async (id: string, day: string, qty: number) => {
        await dispatchAt(h, `${day}T08:00:00Z`, 'usr-a', {
          type: 'sale.completed',
          payload: {
            saleId: `sale-${id}`,
            number: `RCP-N-${id}`,
            channel: 'retail',
            cashierId: 'usr-a',
            shiftId: TECH_SHIFT,
            subtotalUgx: qty * 400,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: qty * 400,
            roundingUgx: 0,
            createdAt: `${day}T08:00:00Z`,
            lines: [
              {
                lineId: `ln-${id}`,
                movementId: `mov-${id}`,
                productId: 'pn',
                batchId: null,
                unitLevel: 'tablet',
                qty,
                qtyBase: qty,
                unitPriceUgx: 400,
                discountUgx: 0,
                costBaseUgx: 0,
              },
            ],
            payments: [{ paymentId: `pay-${id}`, method: 'cash', amountUgx: qty * 400 }],
          },
        });
      };
      await noStock('n1', '2026-11-20', 5);
      await noStock('n2', '2026-11-25', 7);
      await noStock('n3', '2026-11-26', 3);
      await dispatchAt(h, '2026-11-26T09:00:00Z', 'usr-a', {
        type: 'sale.voided',
        payload: {
          voidId: 'void-n3',
          originalSaleId: 'sale-n3',
          reason: 'Cancelled',
          voidedAt: '2026-11-26T09:00:00Z',
          lines: [
            {
              movementId: 'mov-void-n3',
              originalMovementId: 'mov-n3',
              batchId: null,
              productId: 'pn',
              qtyBase: 3,
            },
          ],
        },
      });
      const r = await negativeStockReport(h.db, {});
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0]).toMatchObject({
        product: 'Zinc',
        qtyBase: 12,
        lines: 2,
        oldestDay: '2026-11-20',
        latestDay: '2026-11-25',
        onHandQtyBase: 0,
      });
      expect(r.totals).toEqual({ products: 1, lines: 2, qtyBase: 12 });
      // A delivery that covers the shortfall clears it.
      await receive(h, {
        id: 'bn',
        productId: 'pn',
        cost: 100,
        qty: 50,
        expiry: '2028-01-31',
        supplier: 's1',
        at: '2026-11-27T08:00:00Z',
      });
      const after = await negativeStockReport(h.db, {});
      expect(after.rows).toHaveLength(0);
    } finally {
      h.close();
    }
  });
});

describe('M13 review fix: sales made on no stock are costed once a delivery covers them', () => {
  async function noStockSale(h: TestHarness, id: string, day: string, qty: number) {
    await dispatchAt(h, `${day}T08:00:00Z`, 'usr-a', {
      type: 'sale.completed',
      payload: {
        saleId: `sale-${id}`,
        number: `RCP-N-${id}`,
        channel: 'retail',
        cashierId: 'usr-a',
        shiftId: TECH_SHIFT,
        subtotalUgx: qty * 400,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: qty * 400,
        roundingUgx: 0,
        createdAt: `${day}T08:00:00Z`,
        lines: [
          {
            lineId: `ln-${id}`,
            movementId: `mov-${id}`,
            productId: 'pn',
            batchId: null,
            unitLevel: 'tablet',
            qty,
            qtyBase: qty,
            unitPriceUgx: 400,
            discountUgx: 0,
            costBaseUgx: 0,
          },
        ],
        payments: [{ paymentId: `pay-${id}`, method: 'cash', amountUgx: qty * 400 }],
      },
    });
  }
  const RANGE_N = { fromDay: '2026-11-01', toDay: '2026-11-30' };

  async function seedNoStock(): Promise<TestHarness> {
    const h = await setupHarness();
    await addProduct(h, 'pn', { brandName: 'Zinc' });
    await openTechShift(h);
    await noStockSale(h, 'n1', '2026-11-20', 5);
    await noStockSale(h, 'n2', '2026-11-25', 7);
    return h;
  }

  it('flags open lines, then costs them at the covering batch (also across two batches)', async () => {
    const h = await seedNoStock();
    try {
      const open = await salesReport(h.db, { ...RANGE_N, groupBy: 'day' });
      expect(open.totals).toMatchObject({ revenueUgx: 4_800, costUgx: 0, profitUgx: 4_800 });
      expect(open.uncostedLines).toBe(2);

      // A delivery of 8 at cost 100 covers n1 (5) fully and n2 (3 of 7): oldest first.
      await receive(h, {
        id: 'bn1',
        productId: 'pn',
        cost: 100,
        qty: 8,
        expiry: '2028-01-31',
        supplier: 's1',
        at: '2026-11-26T08:00:00Z',
      });
      const partial = await salesReport(h.db, { ...RANGE_N, groupBy: 'day' });
      expect(partial.totals).toMatchObject({ costUgx: 800, profitUgx: 4_000 });
      expect(partial.uncostedLines).toBe(1);

      // The rest arrives in a dearer batch: n2's last 4 units are costed at 150.
      await receive(h, {
        id: 'bn2',
        productId: 'pn',
        cost: 150,
        qty: 10,
        expiry: '2028-02-28',
        supplier: 's1',
        at: '2026-11-27T08:00:00Z',
      });
      const full = await salesReport(h.db, { ...RANGE_N, groupBy: 'day' });
      expect(full.totals).toMatchObject({ costUgx: 800 + 4 * 150, profitUgx: 4_800 - 1_400 });
      expect(full.uncostedLines).toBe(0);
      expect(full.totals.marginBps).toBe(ratioBps(3_400, 4_800));

      // The same cost feeds the expiry-losses cost of goods sold.
      const losses = await expiryLossesReport(h.db, RANGE_N);
      expect(losses.rows.find((r) => r.month === '2026-11')?.cogsUgx).toBe(1_400);

      // And it is reproduced exactly by a rebuild from the ops.
      const before = JSON.stringify(await salesReport(h.db, { ...RANGE_N, groupBy: 'product' }));
      await rebuildProjections(h.db);
      expect(JSON.stringify(await salesReport(h.db, { ...RANGE_N, groupBy: 'product' }))).toBe(
        before,
      );
    } finally {
      h.close();
    }
  });

  it('an upgrade of a ledger written before the column existed links every line exactly', async () => {
    const h = await seedNoStock();
    try {
      await receive(h, {
        id: 'bn1',
        productId: 'pn',
        cost: 100,
        qty: 12,
        expiry: '2028-01-31',
        supplier: 's1',
        at: '2026-11-26T08:00:00Z',
      });
      // Simulate the pre-M13 schema: no column, no index on it.
      await sql`DROP INDEX idx_sale_lines_movement`.execute(h.db);
      await sql`ALTER TABLE sale_lines DROP COLUMN movement_id`.execute(h.db);
      await sql`PRAGMA user_version = 2`.execute(h.db);
      await runLedgerMigrations(h.db, { rebuild: async (d) => void (await rebuildProjections(d)) }); // migration 4 replays the ops
      const lines = await h.db
        .selectFrom('sale_lines')
        .select(['id', 'movement_id'])
        .orderBy('id')
        .execute();
      expect(lines).toEqual([
        { id: 'ln-n1', movement_id: 'mov-n1' },
        { id: 'ln-n2', movement_id: 'mov-n2' },
      ]);
      const r = await salesReport(h.db, { ...RANGE_N, groupBy: 'day' });
      expect(r.totals).toMatchObject({ costUgx: 1_200, profitUgx: 3_600 });
      expect(r.uncostedLines).toBe(0);
    } finally {
      h.close();
    }
  });
});

describe('M13 review fix: shifts that cross midnight', () => {
  it('lists a shift on every day it overlaps and marks it as spanning days', async () => {
    const h = await setupHarness();
    try {
      // 22:00 Kampala on the 26th to 02:30 on the 27th, and another left open since the 20th.
      await dispatchAt(h, '2026-11-20T06:00:00Z', 'usr-a', {
        type: 'shift.opened',
        payload: {
          shiftId: 'open-long',
          userId: 'usr-a',
          openingFloatUgx: 1_000,
          openedAt: '2026-11-20T06:00:00Z',
        },
      });
      const till2 = await h.secondDevice(); // one device holds one open shift
      await dispatchAt(
        h,
        '2026-11-26T19:00:00Z',
        'usr-b',
        {
          type: 'shift.opened',
          payload: {
            shiftId: 'night',
            userId: 'usr-b',
            openingFloatUgx: 5_000,
            openedAt: '2026-11-26T19:00:00Z',
          },
        },
        {},
        till2,
      );
      await dispatchAt(
        h,
        '2026-11-26T23:30:00Z',
        'usr-b',
        {
          type: 'shift.closed',
          payload: {
            shiftId: 'night',
            closedAt: '2026-11-26T23:30:00Z',
            countedCashUgx: 5_000,
            expectedCashUgx: 5_000,
          },
        },
        {},
        till2,
      );
      const nowMs = Date.parse('2026-11-28T09:00:00Z');
      const d26 = await dayCloseReport(h.db, { day: '2026-11-26', nowMs });
      const d27 = await dayCloseReport(h.db, { day: '2026-11-27', nowMs });
      const flags = (r: typeof d26) => r.shifts.map((s) => [s.shiftId, s.spansDays]);
      expect(flags(d26)).toEqual([
        ['open-long', true],
        ['night', true],
      ]);
      expect(flags(d27)).toEqual([
        ['open-long', true],
        ['night', true],
      ]);
      // A shift on its own day is not flagged, and one left open today is just open, not spanning.
      const d20 = await dayCloseReport(h.db, { day: '2026-11-20', nowMs });
      expect(flags(d20)).toEqual([['open-long', true]]);
      const d28 = await dayCloseReport(h.db, { day: '2026-11-28', nowMs });
      expect(flags(d28)).toEqual([['open-long', true]]);
    } finally {
      h.close();
    }
  });
});

describe('M13 permissions: cost and profit only with costs.view', () => {
  async function staffed(): Promise<TestHarness> {
    const h = await seed();
    const mk = async (
      id: string,
      role: 'owner' | 'cashier' | 'pharmacist' | 'stock_clerk',
      pin: string,
      actor: string,
    ) => {
      const payload = await buildUserCreatedPayload(
        {
          userId: id,
          displayName: id,
          role,
          pin,
          password: role === 'owner' || role === 'pharmacist' ? 'password-123' : null,
          createdAt: '2026-11-28T00:00:00Z',
        },
        { pin: FAST, password: FAST },
      );
      await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: actor }));
    };
    await mk('own', 'owner', '1111', 'whoever');
    await mk('cash', 'cashier', '2222', 'own');
    await mk('pharm', 'pharmacist', '3333', 'own');
    return h;
  }

  it('hides costs and profit from a role without costs.view, and refuses cost-only reports', async () => {
    const h = await staffed();
    try {
      // Give the pharmacist reports.view but not costs.view.
      await h.bus.dispatch(
        {
          type: 'role.permissions_set',
          payload: {
            role: 'pharmacist',
            allow: ['reports.view', 'alerts.use'],
            request: [],
          },
        },
        h.ctx({ actorUserId: 'own' }),
      );
      const owner = await salesReport(h.db, { ...RANGE, groupBy: 'day', actorUserId: 'own' });
      expect(owner.costsHidden).toBe(false);
      expect(owner.totals.profitUgx).toBe(40_900);

      const pharm = await salesReport(h.db, { ...RANGE, groupBy: 'day', actorUserId: 'pharm' });
      expect(pharm.costsHidden).toBe(true);
      expect(pharm.totals.revenueUgx).toBe(159_900);
      for (const row of [...pharm.rows, pharm.totals]) {
        expect(row.costUgx).toBeNull();
        expect(row.profitUgx).toBeNull();
        expect(row.marginBps).toBeNull();
      }
      const val = await stockValuationReport(h.db, {
        actorUserId: 'pharm',
        asOfDay: '2026-11-28',
        nowMs: AS_AT_NOW,
      });
      // Even the order must not reveal cost: categories are ranked by retail value instead.
      const byCat = await stockValuationReport(h.db, {
        actorUserId: 'pharm',
        asOfDay: '2026-11-28',
        nowMs: AS_AT_NOW,
        groupBy: 'category',
      });
      expect(byCat.rows.map((r) => r.retailUgx)).toEqual(
        [...byCat.rows.map((r) => r.retailUgx)].sort((a, b) => b - a),
      );
      expect(val.totals.costUgx).toBeNull();
      expect(val.totals.retailUgx).toBeGreaterThan(0);
      expect(JSON.stringify(val)).not.toMatch(/"costUgx":\d/);
      const risk = await expiryRiskReport(h.db, {
        actorUserId: 'pharm',
        asOfDay: '2026-11-28',
        nowMs: AS_AT_NOW,
      });
      expect(risk.totals.costUgx).toBeNull();
      const batches = await expiryRiskBatches(h.db, {
        month: '2026-12',
        actorUserId: 'pharm',
        asOfDay: '2026-11-28',
        nowMs: AS_AT_NOW,
      });
      expect(batches[0]?.costUgx).toBeNull();
      const losses = await expiryLossesReport(h.db, { ...RANGE, actorUserId: 'pharm' });
      expect(losses.totals.totalCostUgx).toBeNull();
      // Supplier price history is nothing but cost.
      await expect(
        supplierPriceReport(h.db, {
          fromDay: '2026-01-01',
          toDay: '2026-12-31',
          actorUserId: 'pharm',
        }),
      ).rejects.toMatchObject({ permission: 'costs.view' });
      const movers = await moversReport(h.db, { ...RANGE, actorUserId: 'pharm' });
      expect(movers.dead[0]?.onHandCostUgx).toBeNull();
      expect(movers.deadTotals.costUgx).toBeNull();
    } finally {
      h.close();
    }
  });

  it('refuses reports to a role without reports.view and to nobody signed in', async () => {
    const h = await staffed();
    try {
      await expect(
        salesReport(h.db, { ...RANGE, groupBy: 'day', actorUserId: 'cash' }),
      ).rejects.toBeInstanceOf(PermissionDeniedError);
      await expect(
        dailySalesSummary(h.db, { day: RANGE.toDay, actorUserId: 'cash', includeStaff: true }),
      ).rejects.toMatchObject({ permission: 'reports.view' });
      const denied = { ...RANGE, actorUserId: 'cash', channel: 'all', nowMs: AS_AT_NOW } as const;
      for (const read of [
        () => salesTrendReport(h.db, denied),
        () => topSalesProductsReport(h.db, denied),
        () => receivablesAgeingTotals(h.db, { ...denied, asOfDay: '2026-11-28' }),
      ]) {
        await expect(read()).rejects.toMatchObject({ permission: 'reports.view' });
      }
      await expect(
        dayCloseReport(h.db, { day: '2026-11-27', actorUserId: null }),
      ).rejects.toMatchObject({ code: 'unknown_actor' });
      expect(await resolveReportAccess(h.db, 'cash')).toEqual({
        canView: false,
        canViewCosts: false,
      });
      expect(await resolveReportAccess(h.db, 'own')).toEqual({ canView: true, canViewCosts: true });
      // The pharmacist holds both by default.
      expect(await resolveReportAccess(h.db, 'pharm')).toEqual({
        canView: true,
        canViewCosts: true,
      });
    } finally {
      h.close();
    }
  });

  it('checks dashboard backup permissions again when a user keeps their reports access', async () => {
    const h = await staffed();
    try {
      const backedUpAt = '2026-11-27T12:00:00.000Z';
      await h.bus.dispatch(
        {
          type: 'backup.completed',
          payload: {
            backupId: 'reports-test-backup',
            destination: 'file',
            at: backedUpAt,
            bytes: 10,
            opCount: 5,
            contentDigest: `sha256:${'a'.repeat(64)}`,
          },
        },
        h.ctx({ actorUserId: 'own' }),
      );
      await h.bus.dispatch(
        {
          type: 'role.permissions_set',
          payload: { role: 'pharmacist', allow: ['reports.view', 'backup.manage'], request: [] },
        },
        h.ctx({ actorUserId: 'own' }),
      );
      expect(await readDashboardAccess(h.db, 'pharm')).toMatchObject({
        canView: true,
        canManageBackup: true,
        lastBackup: { destination: 'file', last_at: backedUpAt },
      });
      await h.bus.dispatch(
        {
          type: 'role.permissions_set',
          payload: { role: 'pharmacist', allow: ['reports.view'], request: [] },
        },
        h.ctx({ actorUserId: 'own' }),
      );
      expect(await readDashboardAccess(h.db, 'pharm')).toEqual({
        canView: true,
        canViewAudit: false,
        canManageBackup: false,
        lastBackup: undefined,
      });
      expect(await readDashboardAccess(h.db, 'cash')).toEqual({ canView: false });
    } finally {
      h.close();
    }
  });

  it('publishes dashboard access changes after a committed ledger page or completed replay', async () => {
    const local = await staffed();
    const remote = await setupHarness('reports-till-2');
    const changes: number[] = [];
    const stop = local.bus.subscribeAccessChanges(() => changes.push(local.bus.getAccessVersion()));
    try {
      const now = Date.UTC(2026, 11, 5);
      const setBackupAccess = (h: TestHarness, allowed: boolean, nowMs: number) =>
        h.bus.dispatch(
          {
            type: 'role.permissions_set',
            payload: {
              role: 'pharmacist',
              allow: allowed ? ['reports.view', 'backup.manage'] : ['reports.view'],
              request: [],
            },
          },
          h.ctx({ actorUserId: 'own', nowMs }),
        );
      const version = local.bus.getAccessVersion();
      await setBackupAccess(local, true, now);
      expect(changes).toEqual([version + 1]);
      await remote.bus.ingestRemoteOps(await allOps(local.db), now);
      const revoke = await setBackupAccess(remote, false, now + 1_000);

      await expect(
        local.bus.ingestRemoteOps([revoke], now + 1_000, {
          afterApply: async () => {
            throw new Error('Test transaction aborted');
          },
        }),
      ).rejects.toThrow('Test transaction aborted');
      expect(changes).toEqual([version + 1]);
      expect(await readDashboardAccess(local.db, 'pharm')).toMatchObject({ canManageBackup: true });

      await local.bus.ingestRemoteOps([revoke], now + 1_000);
      expect(changes).toEqual([version + 1, version + 2]);
      expect(await readDashboardAccess(local.db, 'pharm')).toMatchObject({
        canView: true,
        canManageBackup: false,
      });
      expect(await local.bus.ingestRemoteOps([revoke], now + 1_000)).toMatchObject({ inserted: 0 });
      expect(await local.bus.replayIfDue()).toBe(false);

      const restore = await setBackupAccess(remote, true, now + 2_000);
      await local.bus.dispatch(
        {
          type: 'product.upserted',
          payload: { productId: 'other-product', fields: { brandName: 'Example stock' } },
        },
        local.ctx({ actorUserId: 'own', nowMs: now + 3_000 }),
      );
      expect(
        await local.bus.ingestRemoteOps([restore], now + 3_000, { replay: 'defer' }),
      ).toMatchObject({
        inserted: 1,
        replayDue: true,
      });
      expect(changes).toEqual([version + 1, version + 2]);
      expect(await readDashboardAccess(local.db, 'pharm')).toMatchObject({
        canManageBackup: false,
      });
      expect(await local.bus.replayIfDue()).toBe(true);
      expect(changes).toEqual([version + 1, version + 2, version + 3]);
      expect(await readDashboardAccess(local.db, 'pharm')).toMatchObject({ canManageBackup: true });
    } finally {
      stop();
      remote.close();
      local.close();
    }
  });

  it('a ledger with no users yet is open, like the command bus', async () => {
    const h = await setupHarness();
    try {
      expect(await resolveReportAccess(h.db, null)).toEqual({ canView: true, canViewCosts: true });
    } finally {
      h.close();
    }
  });
});
