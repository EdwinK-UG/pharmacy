import { describe, expect, it } from 'vitest';
import { autoBatchNo, isAutoBatchNo, nextAutoBatchSeq, supplierShortCode } from './auto-batch.js';
import { rebuildProjections } from './projections.js';
import { addProduct, setupHarness, type TestHarness } from './test-harness.js';

describe('automatic batch ids', () => {
  it('names a batch NB-<supplier>-<yyyymmdd>-<n>', () => {
    expect(supplierShortCode('Kampala Pharma Distributors')).toBe('KAMP');
    expect(supplierShortCode('  a&b  ')).toBe('AB');
    expect(supplierShortCode('')).toBe('SUP');
    expect(supplierShortCode(null)).toBe('SUP');
    expect(autoBatchNo('KAMP', '2026-12-02', 1)).toBe('NB-KAMP-20261202-1');
    expect(autoBatchNo('KAMP', '2026-12-02', 12)).toBe('NB-KAMP-20261202-12');
    expect(() => autoBatchNo('KAMP', '2026-12-2', 1)).toThrow();
    expect(() => autoBatchNo('KAMP', '2026-12-02', 0)).toThrow();
  });

  it('recognises only the shape the app makes', () => {
    expect(isAutoBatchNo('NB-KAMP-20261202-1')).toBe(true);
    expect(isAutoBatchNo('NB-SUP-20261202-37')).toBe(true);
    expect(isAutoBatchNo('AB123')).toBe(false);
    expect(isAutoBatchNo('NB-20261202-1')).toBe(false);
    expect(isAutoBatchNo('nb-kamp-20261202-1')).toBe(false);
  });
});

async function grn(
  h: TestHarness,
  id: string,
  lines: Array<{ batchNo: string; batchAuto?: boolean; expiryDate?: string }>,
) {
  return h.bus.dispatch(
    {
      type: 'grn.posted',
      payload: {
        grnId: `grn-${id}`,
        grnNo: `GRN-T1-${id}`,
        supplierId: 'sup-1',
        invoiceNo: `INV-${id}`,
        invoiceDate: '2026-11-28',
        subtotalUgx: 1000 * lines.length,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: 1000 * lines.length,
        payableId: `ap-${id}`,
        verifiedBy: 'usr-clerk',
        postedAt: '2026-11-28T09:00:00Z',
        lines: lines.map((l, i) => ({
          lineId: `gl-${id}-${String(i)}`,
          movementId: `mov-${id}-${String(i)}`,
          batchId: `batch-${id}-${String(i)}`,
          productId: 'p1',
          description: 'AMOXYL',
          invoicedQty: 1,
          receivedQty: 1,
          freeQty: 0,
          unitLevel: 'box',
          unitBaseQty: 100,
          qtyBaseReceived: 100,
          unitCostUgx: 1000,
          costPerBaseUnitUgx: 10,
          lineTotalUgx: 1000,
          batchNo: l.batchNo,
          ...(l.batchAuto ? { batchAuto: true } : {}),
          expiryDate: l.expiryDate ?? '2028-06-30',
          verified: true,
        })),
      },
    },
    h.ctx(),
  );
}

async function setup(): Promise<TestHarness> {
  const h = await setupHarness();
  await addProduct(h, 'p1');
  await h.bus.dispatch(
    {
      type: 'supplier.upserted',
      payload: { supplierId: 'sup-1', fields: { name: 'Kampala Pharma' } },
    },
    h.ctx(),
  );
  return h;
}

describe('no batch on the invoice: GRN with an automatic batch id', () => {
  it('posts the batch flagged as automatic, keeps the expiry, and rebuilds identically', async () => {
    const h = await setup();
    try {
      await grn(h, 'a', [{ batchNo: 'NB-KAMP-20261128-1', batchAuto: true }, { batchNo: 'REAL1' }]);
      const rows = await h.db
        .selectFrom('batches')
        .select(['batch_no', 'batch_auto', 'expiry_date'])
        .orderBy('batch_no')
        .execute();
      expect(rows).toEqual([
        { batch_no: 'NB-KAMP-20261128-1', batch_auto: 1, expiry_date: '2028-06-30' },
        { batch_no: 'REAL1', batch_auto: 0, expiry_date: '2028-06-30' },
      ]);
      const before = await h.db.selectFrom('batches').selectAll().orderBy('id').execute();
      const levels = await h.db
        .selectFrom('stock_levels')
        .selectAll()
        .orderBy('batch_id')
        .execute();
      await rebuildProjections(h.db);
      expect(await h.db.selectFrom('batches').selectAll().orderBy('id').execute()).toEqual(before);
      expect(
        await h.db.selectFrom('stock_levels').selectAll().orderBy('batch_id').execute(),
      ).toEqual(levels);
    } finally {
      h.close();
    }
  });

  it('numbers the next batch of the same supplier and day after the highest used', async () => {
    const h = await setup();
    try {
      expect(await nextAutoBatchSeq(h.db, 'KAMP', '2026-11-28')).toBe(1);
      await grn(h, 'a', [
        { batchNo: 'NB-KAMP-20261128-1', batchAuto: true },
        { batchNo: 'NB-KAMP-20261128-2', batchAuto: true },
      ]);
      expect(await nextAutoBatchSeq(h.db, 'KAMP', '2026-11-28')).toBe(3);
      expect(await nextAutoBatchSeq(h.db, 'KAMP', '2026-11-29')).toBe(1);
      expect(await nextAutoBatchSeq(h.db, 'OTHR', '2026-11-28')).toBe(1);
    } finally {
      h.close();
    }
  });

  it('still blocks an expired batch and still needs an expiry, auto or not', async () => {
    const h = await setup();
    try {
      await expect(
        grn(h, 'x', [{ batchNo: 'NB-KAMP-20261128-1', batchAuto: true, expiryDate: '2020-01-31' }]),
      ).rejects.toThrow(/Blocked receiving expired batch/);
      await expect(
        h.bus.dispatch(
          {
            type: 'grn.posted',
            payload: {
              grnId: 'g',
              grnNo: 'G',
              supplierId: 'sup-1',
              invoiceNo: 'I',
              invoiceDate: '2026-11-28',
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
                  productId: 'p1',
                  description: 'd',
                  invoicedQty: 1,
                  receivedQty: 1,
                  freeQty: 0,
                  unitLevel: 'box',
                  unitBaseQty: 100,
                  qtyBaseReceived: 100,
                  unitCostUgx: 0,
                  costPerBaseUnitUgx: 0,
                  lineTotalUgx: 0,
                  batchNo: 'NB-KAMP-20261128-1',
                  batchAuto: true,
                  expiryDate: 'soon',
                  verified: true,
                },
              ],
            },
          } as never,
          h.ctx(),
        ),
      ).rejects.toThrow();
    } finally {
      h.close();
    }
  });

  it('refuses an automatic id when the owner switched it off, or one that is not in the automatic shape', async () => {
    const h = await setup();
    try {
      await expect(grn(h, 'bad', [{ batchNo: 'AB123', batchAuto: true }])).rejects.toThrow(
        /must look like NB-/,
      );
      await h.bus.dispatch(
        {
          type: 'setting.changed',
          payload: { key: 'receiving.autoBatchId', value: false } as never,
        },
        h.ctx(),
      );
      await expect(
        grn(h, 'off', [{ batchNo: 'NB-KAMP-20261128-1', batchAuto: true }]),
      ).rejects.toThrow(/switched off/);
      // A typed batch number is unaffected by the setting.
      await grn(h, 'typed', [{ batchNo: 'REAL2' }]);
      expect(await h.db.selectFrom('batches').select('id').execute()).toHaveLength(1);
    } finally {
      h.close();
    }
  });
});
