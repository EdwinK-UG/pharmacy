import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { computeDesiredAlerts } from './alerts.js';
import { quickAddProduct } from './catalogue-seeds.js';
import { ugx } from './money.js';
import { baseQty } from './units.js';
import { selectFefoBatches, type BatchCandidate } from './fefo.js';
import { formatExpiryMmYyyy } from './gs1.js';
import { recordOpeningCount } from './opening-count.js';
import { expiryText, NO_EXPIRY_DATE } from './product-kind.js';
import { rebuildProjections } from './projections.js';
import { expiryRiskReport, stockValuationReport } from './reports/stock.js';
import {
  receiveBatch,
  setupHarness,
  TEST_ASOF,
  TEST_NOW,
  type TestHarness,
} from './test-harness.js';

/** P1b: products that are not medicines (cannulas, gloves, sunscreen): a kind, and stock with no expiry. */

const UNITS = [
  { level: 'piece', name: 'Piece', baseQty: 1, sellPriceUgx: 500, splittable: true },
  { level: 'box', name: 'Box (100)', baseQty: 100, sellPriceUgx: 40000, splittable: true },
];

async function setup(): Promise<TestHarness> {
  const h = await setupHarness();
  await quickAddProduct(h.bus, { productId: 'p-med', brandName: 'Amoxyl', units: UNITS }, h.ctx());
  await quickAddProduct(
    h.bus,
    {
      productId: 'p-can',
      brandName: 'IV cannula 22G',
      kind: 'medical_device_consumable',
      regClass: 'Unclassified',
      units: UNITS,
    },
    h.ctx(),
  );
  await quickAddProduct(
    h.bus,
    {
      productId: 'p-sun',
      brandName: 'Sunscreen',
      kind: 'cosmetic_personal_care',
      regClass: 'Unclassified',
      units: UNITS,
    },
    h.ctx(),
  );
  return h;
}

const snapshot = async (h: TestHarness) => ({
  products: (await sql.raw('SELECT id, kind FROM products ORDER BY id').execute(h.db)).rows,
  batches: (await sql.raw('SELECT * FROM batches ORDER BY id').execute(h.db)).rows,
  levels: (await sql.raw('SELECT * FROM stock_levels ORDER BY batch_id').execute(h.db)).rows,
});

describe('product kind', () => {
  it('defaults to medicine, stores a non-medicine kind, and rebuilds identically', async () => {
    const h = await setup();
    try {
      const kinds = await h.db
        .selectFrom('products')
        .select(['id', 'kind'])
        .orderBy('id')
        .execute();
      expect(kinds).toEqual([
        { id: 'p-can', kind: 'medical_device_consumable' },
        { id: 'p-med', kind: 'medicine' },
        { id: 'p-sun', kind: 'cosmetic_personal_care' },
      ]);
      // A later edit can change the kind (last write wins, like every attribute).
      await h.bus.dispatch(
        { type: 'product.upserted', payload: { productId: 'p-sun', fields: { kind: 'other' } } },
        h.ctx(),
      );
      const before = await snapshot(h);
      await rebuildProjections(h.db);
      expect(await snapshot(h)).toEqual(before);
      expect(
        (
          await h.db
            .selectFrom('products')
            .select('kind')
            .where('id', '=', 'p-sun')
            .executeTakeFirstOrThrow()
        ).kind,
      ).toBe('other');
    } finally {
      h.close();
    }
  });

  it('an unknown kind is refused', async () => {
    const h = await setup();
    try {
      await expect(
        h.bus.dispatch(
          {
            type: 'product.upserted',
            payload: { productId: 'p-can', fields: { kind: 'gadget' as never } },
          },
          h.ctx(),
        ),
      ).rejects.toThrow();
    } finally {
      h.close();
    }
  });

  it('migration 6 adds the column to a version-5 database and every old product is a medicine', async () => {
    const h = await setup();
    try {
      const { runLedgerMigrations, readSchemaVersion, LEDGER_MIGRATIONS } =
        await import('@dawa/db');
      await sql`ALTER TABLE products DROP COLUMN kind`.execute(h.db);
      await sql`PRAGMA user_version = 5`.execute(h.db);
      // Up to migration 8: this checks step 6's own effect (migration 10 rebuilds from the ops).
      const r = await runLedgerMigrations(h.db, { migrations: LEDGER_MIGRATIONS.slice(0, 8) });
      expect(r.applied).toHaveLength(3);
      expect(await readSchemaVersion(h.db)).toBe(8);
      const rows = await h.db.selectFrom('products').select(['id', 'kind']).orderBy('id').execute();
      expect(rows.every((x) => x.kind === 'medicine')).toBe(true);
      // The rebuild gives the kinds back from the ops.
      await rebuildProjections(h.db);
      expect(
        (
          await h.db
            .selectFrom('products')
            .select('kind')
            .where('id', '=', 'p-can')
            .executeTakeFirstOrThrow()
        ).kind,
      ).toBe('medical_device_consumable');
    } finally {
      h.close();
    }
  });
});

describe('stock with no expiry', () => {
  it('a medicine always needs a real expiry, in every way stock comes in', async () => {
    const h = await setup();
    try {
      await expect(
        recordOpeningCount(
          h.bus,
          h.db,
          {
            sectionId: 's1',
            productId: 'p-med',
            unitLevel: 'box',
            unitQty: 1,
            expiryDate: NO_EXPIRY_DATE,
            batchNo: 'X',
          },
          h.ctx(),
        ),
      ).rejects.toThrow(/is a medicine, so it needs an expiry date/);
      await expect(
        receiveBatch(h, {
          batchId: 'b-med',
          productId: 'p-med',
          expiryDate: NO_EXPIRY_DATE,
          qtyBase: 10,
        }),
      ).rejects.toThrow(/medicine, so it needs an expiry/);
      await expect(
        h.bus.dispatch(
          {
            type: 'grn.posted',
            payload: {
              grnId: 'g1',
              grnNo: 'G1',
              supplierId: 's',
              invoiceNo: 'I1',
              invoiceDate: TEST_ASOF,
              subtotalUgx: 0,
              discountUgx: 0,
              taxUgx: 0,
              totalUgx: 0,
              payableId: 'a',
              verifiedBy: 'u',
              postedAt: '2026-11-28T09:00:00Z',
              lines: [
                {
                  lineId: 'l',
                  movementId: 'm',
                  batchId: 'b',
                  productId: 'p-med',
                  description: 'Amoxyl',
                  invoicedQty: 1,
                  receivedQty: 1,
                  freeQty: 0,
                  unitLevel: 'box',
                  unitBaseQty: 100,
                  qtyBaseReceived: 100,
                  unitCostUgx: 0,
                  costPerBaseUnitUgx: 0,
                  lineTotalUgx: 0,
                  batchNo: 'B',
                  expiryDate: NO_EXPIRY_DATE,
                  verified: true,
                },
              ],
            },
          },
          h.ctx(),
        ),
      ).rejects.toThrow(/medicine, so it needs an expiry/);
      expect(await h.db.selectFrom('batches').select('id').execute()).toEqual([]);
    } finally {
      h.close();
    }
  });

  it('a non-medicine can be counted, received and delivered with no expiry', async () => {
    const h = await setup();
    try {
      const a = await recordOpeningCount(
        h.bus,
        h.db,
        {
          sectionId: 's1',
          productId: 'p-can',
          unitLevel: 'box',
          unitQty: 2,
          expiryDate: NO_EXPIRY_DATE,
        },
        h.ctx(),
      );
      expect(a.batchAuto).toBe(true); // no batch on the pack either: flagged automatic
      await receiveBatch(h, {
        batchId: 'b-rcv',
        productId: 'p-sun',
        expiryDate: NO_EXPIRY_DATE,
        qtyBase: 20,
      });
      const rows = await h.db
        .selectFrom('batches')
        .select(['product_id', 'expiry_date'])
        .orderBy('product_id')
        .execute();
      expect(rows).toEqual([
        { product_id: 'p-can', expiry_date: NO_EXPIRY_DATE },
        { product_id: 'p-sun', expiry_date: NO_EXPIRY_DATE },
      ]);
      const before = await snapshot(h);
      await rebuildProjections(h.db);
      expect(await snapshot(h)).toEqual(before);
    } finally {
      h.close();
    }
  });

  it('FEFO: dated stock first, then no-expiry stock oldest received first, and no-expiry is never expired', () => {
    const b = (id: string, expiryDate: string, qty = 10): BatchCandidate => ({
      id,
      productId: 'p',
      batchNo: id,
      expiryDate,
      status: 'available',
      qtyBase: baseQty(qty),
      costPerBaseUnit: ugx(1),
    });
    // Ids are time-ordered ULIDs: 01 was received before 02.
    const sel = selectFefoBatches(
      [b('batch-02', NO_EXPIRY_DATE), b('batch-03', '2027-05-31'), b('batch-01', NO_EXPIRY_DATE)],
      baseQty(25),
      '2026-12-02',
    );
    expect(sel.allocations.map((a) => [a.batchId, a.qtyBase])).toEqual([
      ['batch-03', 10],
      ['batch-01', 10],
      ['batch-02', 5],
    ]);
    expect(sel.shortfallBase).toBe(0);
    // Far in the future, still never expired.
    expect(
      selectFefoBatches([b('only', NO_EXPIRY_DATE)], baseQty(1), '2099-01-01').allocations,
    ).toHaveLength(1);
  });

  it('shows as "No expiry"', () => {
    expect(expiryText(NO_EXPIRY_DATE)).toBe('No expiry');
    expect(expiryText('2028-06-30')).toBe('06/2028');
    expect(formatExpiryMmYyyy(NO_EXPIRY_DATE)).toBe('No expiry');
  });
});

describe('reports and alerts for non-medicines', () => {
  it('valuation counts them (by their kind), expiry reports and alerts leave them out, low stock still works', async () => {
    const h = await setup();
    try {
      await recordOpeningCount(
        h.bus,
        h.db,
        {
          sectionId: 's1',
          productId: 'p-can',
          unitLevel: 'box',
          unitQty: 2,
          expiryDate: NO_EXPIRY_DATE,
          costPerUnitUgx: 30_000,
        },
        h.ctx(),
      );
      await receiveBatch(h, {
        batchId: 'b-med',
        productId: 'p-med',
        expiryDate: '2027-01-31',
        qtyBase: 100,
        costPerBaseUnit: 200,
      });

      const v = await stockValuationReport(h.db, {
        groupBy: 'category',
        asOfDay: TEST_ASOF,
        nowMs: TEST_NOW,
      });
      const cat = v.rows.find((r) => r.label === 'Medical devices / consumables');
      expect(cat).toBeDefined();
      expect(cat?.costUgx).toBe(200 * 300); // 2 boxes of 100 at 300 UGX a piece
      expect(v.rows.some((r) => r.label === 'Uncategorised')).toBe(true); // the medicine

      const risk = await expiryRiskReport(h.db, { asOfDay: TEST_ASOF, nowMs: TEST_NOW });
      expect(risk.months.reduce((n, m) => n + m.qtyBase, 0)).toBe(100); // only the dated medicine
      expect(risk.months.some((m) => m.month.startsWith('9999'))).toBe(false);

      const alerts = await computeDesiredAlerts(h.db, { asOfDateIso: TEST_ASOF });
      expect(alerts.filter((a) => /cannula/i.test(JSON.stringify(a)))).toEqual([]); // plenty on hand, no expiry
    } finally {
      h.close();
    }
  });

  it('low stock still alerts for a non-medicine with no expiry, and the stock counts as sellable', async () => {
    const h = await setup();
    try {
      await recordOpeningCount(
        h.bus,
        h.db,
        {
          sectionId: 's1',
          productId: 'p-can',
          unitLevel: 'piece',
          unitQty: 3,
          expiryDate: NO_EXPIRY_DATE,
        },
        h.ctx(),
      );
      await h.bus.dispatch(
        {
          type: 'alert_rule.set',
          payload: {
            kind: 'stock',
            scopeType: 'product',
            scopeId: 'p-can',
            active: true,
            params: { minQty: 10, unitLevel: 'piece' },
          },
        },
        h.ctx(),
      );
      const low = (await computeDesiredAlerts(h.db, { asOfDateIso: TEST_ASOF })).filter((a) =>
        /low_stock:p-can/.test(a.dedupeKey),
      );
      expect(low).toHaveLength(1);
      // 20 more pieces: no longer low, and none of it is treated as expired.
      await recordOpeningCount(
        h.bus,
        h.db,
        {
          sectionId: 's1',
          productId: 'p-can',
          unitLevel: 'piece',
          unitQty: 20,
          expiryDate: NO_EXPIRY_DATE,
        },
        h.ctx(),
      );
      const after = (await computeDesiredAlerts(h.db, { asOfDateIso: TEST_ASOF })).filter((a) =>
        /p-can/.test(a.dedupeKey),
      );
      expect(after).toEqual([]);
    } finally {
      h.close();
    }
  });
});
