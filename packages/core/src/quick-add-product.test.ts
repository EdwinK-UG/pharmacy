import { describe, expect, it } from 'vitest';
import { quickAddProduct, type QuickAddProductInput } from './catalogue-seeds.js';
import { setupHarness, type TestHarness } from './test-harness.js';

const NOW = Date.parse('2026-12-01T09:00:00.000Z');

function input(over: Partial<QuickAddProductInput> = {}): QuickAddProductInput {
  return {
    productId: 'prod-qa-1',
    brandName: 'Zentamol 500mg',
    newGeneric: { id: 'gen-qa-1', innName: 'Paracetamol' },
    regClass: 'OTC',
    units: [
      { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 300, splittable: true },
      { level: 'strip', name: 'Strip (10)', baseQty: 10, sellPriceUgx: 2500, splittable: true },
    ],
    barcodes: [{ code: '6001234500017', symbology: 'EAN13', unitLevel: 'strip' }],
    ...over,
  };
}

async function counts(h: TestHarness) {
  const [ops, products, generics, units, barcodes] = await Promise.all([
    h.db.selectFrom('ops').select('id').execute(),
    h.db.selectFrom('products').select('id').where('id', '=', 'prod-qa-1').execute(),
    h.db.selectFrom('generics').select('id').where('id', '=', 'gen-qa-1').execute(),
    h.db
      .selectFrom('product_units')
      .select('level')
      .where('product_id', '=', 'prod-qa-1')
      .execute(),
    h.db
      .selectFrom('product_barcodes')
      .select('code')
      .where('product_id', '=', 'prod-qa-1')
      .execute(),
  ]);
  return {
    ops: ops.length,
    products: products.length,
    generics: generics.length,
    units: units.length,
    barcodes: barcodes.length,
  };
}

describe('quickAddProduct saves a product whole or not at all (R1-S2)', () => {
  it('a refused unit leaves no product, generic, unit or barcode behind', async () => {
    const h = await setupHarness();
    const before = await counts(h);
    const bad = input({
      units: [
        { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 300, splittable: true },
        // A price in part-shillings is refused: money is whole UGX.
        { level: 'strip', name: 'Strip (10)', baseQty: 10, sellPriceUgx: 2500.5, splittable: true },
      ],
    });

    await expect(quickAddProduct(h.bus, bad, h.ctx({ nowMs: NOW }))).rejects.toThrow();
    expect(await counts(h)).toEqual(before);

    // Corrected and saved again, it is added once, in full.
    const added = await quickAddProduct(h.bus, input(), h.ctx({ nowMs: NOW }));
    expect(added).toEqual({ productId: 'prod-qa-1', opsCount: 5 });
    expect(await counts(h)).toEqual({
      ops: before.ops + 5,
      products: 1,
      generics: 1,
      units: 2,
      barcodes: 1,
    });
  });

  it('stamps the ops one millisecond apart from the given time, as before', async () => {
    const h = await setupHarness();
    await quickAddProduct(h.bus, input(), h.ctx({ nowMs: NOW }));
    const ops = await h.db
      .selectFrom('ops')
      .select(['type', 'hlc', 'payload'])
      .where('type', 'in', [
        'generic.upserted',
        'product.upserted',
        'product_unit.upserted',
        'product_barcode.upserted',
      ])
      .orderBy('seq')
      .execute();
    expect(ops.map((o) => o.type)).toEqual([
      'generic.upserted',
      'product.upserted',
      'product_unit.upserted',
      'product_unit.upserted',
      'product_barcode.upserted',
    ]);
    expect(ops.map((o) => Number(o.hlc.split('-')[0]))).toEqual([
      NOW,
      NOW + 1,
      NOW + 2,
      NOW + 3,
      NOW + 4,
    ]);
  });
});
