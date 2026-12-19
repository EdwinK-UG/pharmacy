/**
 * One sale for each receipt or invoice number: the database index, the local refusal, the
 * migration that adds the index to an existing ledger, and the day close's number check.
 */
import { LATEST_SCHEMA_VERSION, readSchemaVersion, runLedgerMigrations } from '@dawa/db';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { listSyncConflicts, rebuildProjections } from './projections.js';
import { firstDifference, projectionSnapshot } from './sync-sim.testkit.js';
import { AUTO_DOCUMENT_NUMBER } from './pos-rules.js';
import { checkDayNumbers } from './reports/sale-numbers.js';
import {
  addProduct,
  openTestShift,
  receiveBatch,
  setupHarness,
  type TestHarness,
} from './test-harness.js';

function salePayload(saleId: string, number: string, qty = 2) {
  return {
    saleId,
    number,
    channel: 'retail' as const,
    cashierId: 'usr-clerk',
    shiftId: 'shift-t',
    subtotalUgx: qty * 400,
    discountUgx: 0,
    taxUgx: 0,
    totalUgx: qty * 400,
    roundingUgx: 0,
    createdAt: '2026-11-28T08:00:00.000Z',
    lines: [
      {
        lineId: `ln-${saleId}`,
        productId: 'p1',
        batchId: 'b1',
        movementId: `mov-${saleId}`,
        unitLevel: 'tablet',
        qty,
        qtyBase: qty,
        unitPriceUgx: 400,
        discountUgx: 0,
        costBaseUgx: 200,
      },
    ],
    payments: [{ paymentId: `pay-${saleId}`, method: 'cash' as const, amountUgx: qty * 400 }],
  };
}

async function setup(): Promise<TestHarness> {
  const h = await setupHarness();
  await addProduct(h, 'p1');
  await receiveBatch(h, { batchId: 'b1', productId: 'p1', expiryDate: '2029-06-30', qtyBase: 100 });
  await openTestShift(h);
  return h;
}

const sell = (h: TestHarness, saleId: string, number: string, qty?: number) =>
  h.bus.dispatch({ type: 'sale.completed', payload: salePayload(saleId, number, qty) }, h.ctx());

/** A sale another device wrote, as it stands here once synced (made-up). */
const otherDeviceSale = (h: TestHarness, id: string, number: string) =>
  sql`
    INSERT INTO sales (id, number, branch_id, device_id, cashier_id, channel, status, subtotal,
                       discount, tax, total, rounding, created_at)
    VALUES (${id}, ${number}, 'br-main', 'dev-other-till', 'usr-clerk', 'retail', 'completed',
            400, 0, 0, 400, 0, '2026-11-28T09:00:00.000Z')
  `.execute(h.db);

const stockLeft = async (h: TestHarness) =>
  (
    await h.db
      .selectFrom('stock_levels')
      .select('qty_base')
      .where('batch_id', '=', 'b1')
      .executeTakeFirstOrThrow()
  ).qty_base;

describe('one sale for each receipt number', () => {
  it('a sale written here with a number another sale has is refused, and nothing is written', async () => {
    const h = await setup();
    try {
      await sell(h, 'sale-1', 'RCP-T1-000001');
      const opsBefore = await h.db.selectFrom('ops').select('id').execute();
      await expect(sell(h, 'sale-2', 'RCP-T1-000001')).rejects.toThrow(/already used/);
      expect(await h.db.selectFrom('ops').select('id').execute()).toHaveLength(opsBefore.length);
      expect(await h.db.selectFrom('sales').select(['id', 'number']).execute()).toEqual([
        { id: 'sale-1', number: 'RCP-T1-000001' },
      ]);
      expect(await stockLeft(h)).toBe(98);
      expect(await listSyncConflicts(h.db)).toEqual([]);
      // The number the till gives itself is free, so the sale goes through.
      const op = await sell(h, 'sale-2', AUTO_DOCUMENT_NUMBER);
      const auto = (op.payload as { number: string }).number;
      expect(auto).toMatch(/^RCP-[A-Z0-9]+-\d{6}$/);
      const numbers = await h.db.selectFrom('sales').select('number').orderBy('id').execute();
      expect(numbers.map((r) => r.number)).toEqual(['RCP-T1-000001', auto]);
    } finally {
      h.close();
    }
  });

  it("the next automatic receipt skips a number another device's sale already holds", async () => {
    const h = await setup();
    try {
      const own = await sell(h, 'sale-1', AUTO_DOCUMENT_NUMBER);
      const first = (own.payload as { number: string }).number;
      const series = first.slice(0, -6);
      // A sale synced from another device holds this till's next two numbers.
      await otherDeviceSale(h, 'sale-x2', `${series}000002`);
      await otherDeviceSale(h, 'sale-x3', `${series}000003`);
      const op = await sell(h, 'sale-2', AUTO_DOCUMENT_NUMBER);
      expect((op.payload as { number: string }).number).toBe(`${series}000004`);
      expect(await stockLeft(h)).toBe(96);
    } finally {
      h.close();
    }
  });

  it('a sale holding the largest number of the series does not stop the till', async () => {
    const h = await setup();
    try {
      const own = await sell(h, 'sale-1', AUTO_DOCUMENT_NUMBER);
      const series = (own.payload as { number: string }).number.slice(0, -6);
      await otherDeviceSale(h, 'sale-top', `${series}${String(Number.MAX_SAFE_INTEGER)}`);
      await otherDeviceSale(h, 'sale-x2', `${series}000002`);
      const op = await sell(h, 'sale-2', AUTO_DOCUMENT_NUMBER);
      expect((op.payload as { number: string }).number).toBe(`${series}000003`);
    } finally {
      h.close();
    }
  });

  it("another device's sales do not move this till's numbers, however high or many", async () => {
    const h = await setup();
    try {
      const own = await sell(h, 'sale-1', AUTO_DOCUMENT_NUMBER);
      const series = (own.payload as { number: string }).number.slice(0, -6);
      // One just below the largest number a series can have, and the next 70 after this till's.
      await otherDeviceSale(h, 'sale-near-top', `${series}${String(Number.MAX_SAFE_INTEGER - 1)}`);
      for (let n = 2; n <= 71; n += 1) {
        await otherDeviceSale(h, `sale-x${String(n)}`, `${series}${String(n).padStart(6, '0')}`);
      }
      const a = await sell(h, 'sale-2', AUTO_DOCUMENT_NUMBER, 1);
      const b = await sell(h, 'sale-3', AUTO_DOCUMENT_NUMBER, 1);
      expect((a.payload as { number: string }).number).toBe(`${series}000072`);
      expect((b.payload as { number: string }).number).toBe(`${series}000073`);
    } finally {
      h.close();
    }
  });

  it('the database holds one sale per number', async () => {
    const h = await setup();
    try {
      await sell(h, 'sale-1', 'RCP-T1-000001');
      await sell(h, 'sale-2', 'RCP-T1-000002');
      await expect(
        sql`UPDATE sales SET number = 'RCP-T1-000001' WHERE id = 'sale-2'`.execute(h.db),
      ).rejects.toThrow(/UNIQUE/);
    } finally {
      h.close();
    }
  });

  it('migration 17 tells apart sales that already share a number, then the rebuild keeps the first', async () => {
    const h = await setup();
    try {
      // A ledger written by the previous version, where two sales got one number.
      await sql`DROP INDEX ux_sales_number`.execute(h.db);
      await sql`PRAGMA user_version = 16`.execute(h.db);
      await sell(h, 'sale-1', 'RCP-T1-000001', 2);
      await sell(h, 'sale-2', 'RCP-T1-000001', 3);
      expect(await h.db.selectFrom('sales').select('id').execute()).toHaveLength(2);

      // No `rebuild` is passed: the step tells the old repeats apart as the projection does.
      const r = await runLedgerMigrations(h.db);
      expect(r.applied).toEqual([expect.stringMatching(/^17: /), expect.stringMatching(/^18: /)]);
      expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION);
      const sales = await h.db.selectFrom('sales').select(['id', 'number']).orderBy('id').execute();
      expect(sales).toEqual([
        { id: 'sale-1', number: 'RCP-T1-000001' },
        { id: 'sale-2', number: 'RCP-T1-000001 (sale-2)' },
      ]);
      // Both sales still count.
      expect(await stockLeft(h)).toBe(95);
      const clash = await listSyncConflicts(h.db);
      expect(clash.map((c) => [c.kind, c.code, c.winner_id, c.loser_id])).toEqual([
        ['sale_number', 'RCP-T1-000001', 'sale-1', 'sale-2'],
      ]);
      // From now on a repeat is refused.
      await expect(sell(h, 'sale-3', 'RCP-T1-000001')).rejects.toThrow(/already used/);
      // A rebuild gives the same rows and the same listed clash.
      const before = await projectionSnapshot(h.db);
      await rebuildProjections(h.db);
      expect(firstDifference(before, await projectionSnapshot(h.db))).toBeNull();
      // Repeating the step (a power cut before the version was written) is harmless.
      await sql`PRAGMA user_version = 16`.execute(h.db);
      await runLedgerMigrations(h.db);
      expect(await listSyncConflicts(h.db)).toHaveLength(1);
      expect(
        await h.db.selectFrom('sales').select(['id', 'number']).orderBy('id').execute(),
      ).toEqual(sales);
    } finally {
      h.close();
    }
  });
});

describe('day close: receipt and invoice numbers', () => {
  const DAY = '2026-11-28T00:00:00.000Z';
  const NEXT = '2026-11-29T00:00:00.000Z';

  async function seed(
    h: TestHarness,
    rows: [id: string, number: string, at: string, dev?: string][],
  ) {
    for (const [id, number, at, dev] of rows) {
      await sql`
        INSERT INTO sales (id, number, branch_id, device_id, cashier_id, channel, status, subtotal,
                           discount, tax, total, rounding, created_at)
        VALUES (${id}, ${number}, 'br-main', ${dev ?? 'dev-t-1'}, 'usr-clerk', 'retail',
                'completed', 1000, 0, 0, 1000, 0, ${at})`.execute(h.db);
    }
  }

  it('lists numbers missing from each till series, from the day before on', async () => {
    const h = await setupHarness();
    try {
      await seed(h, [
        ['s1', 'RCP-T1-000001', '2026-11-27T09:00:00.000Z'],
        ['s2', 'RCP-T1-000002', '2026-11-27T10:00:00.000Z'],
        // Another device's sale shown under its own name is not part of the series.
        ['s9', 'RCP-T1-000009 (s9)', '2026-11-27T11:00:00.000Z', 'dev-t-2'],
        ['s3', 'RCP-T1-000004', '2026-11-28T09:00:00.000Z'],
        ['s4', 'RCP-T1-000006', '2026-11-28T10:00:00.000Z'],
        // Number 5 was written with a clock a day off: it is there, so not missing.
        ['s5', 'RCP-T1-000005', '2026-11-26T10:00:00.000Z'],
        // A second till's series starts at 1.
        ['s6', 'RCP-T2-000002', '2026-11-28T09:30:00.000Z', 'dev-t-2'],
        ['s7', 'INV-T1-000001', '2026-11-28T11:00:00.000Z'],
      ]);
      const check = await checkDayNumbers(h.db, DAY, NEXT);
      expect(check.missing).toEqual(['RCP-T1-000003', 'RCP-T2-000001']);
      expect(check.missingCount).toBe(2);
      expect(check.repeated).toEqual([]);
    } finally {
      h.close();
    }
  });

  it('lists numbers given to two sales, with the number the later one is shown under', async () => {
    const h = await setup();
    try {
      await sql`DROP INDEX ux_sales_number`.execute(h.db);
      await sql`PRAGMA user_version = 16`.execute(h.db);
      await sell(h, 'sale-1', 'RCP-T1-000001');
      await sell(h, 'sale-2', 'RCP-T1-000001');
      await runLedgerMigrations(h.db);
      const check = await checkDayNumbers(h.db, DAY, NEXT);
      expect(check.repeated).toEqual([
        { number: 'RCP-T1-000001', laterNumber: 'RCP-T1-000001 (sale-2)' },
      ]);
      expect(check.missing).toEqual([]);
    } finally {
      h.close();
    }
  });
});
