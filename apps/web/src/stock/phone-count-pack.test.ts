import { buildCountPack, parseCountPack } from '@dawa/core';
import { describe, expect, it } from 'vitest';
import { packProductsFromCatalogue } from './phone-count-pack.js';

describe('what goes into a count pack', () => {
  it('has names, barcodes and pack units, and never a price', async () => {
    const products = packProductsFromCatalogue([
      {
        id: 'p1',
        brandName: 'Amoxyl',
        genericName: 'Amoxicillin',
        strengthValue: '500',
        strengthUnit: 'mg',
        dosageForm: 'capsule',
        barcodes: ['6001', '6001', ' '],
        // The catalogue record carries the sell price; the pack must drop it.
        units: [
          {
            level: 'box',
            name: 'Box',
            baseQty: 100,
            sellPriceUgx: 30_000,
            splittable: true,
          } as never,
        ],
        totalSellableBase: 500,
        batches: [{ batchNo: 'SECRET' }],
      } as never,
    ]);
    const pack = await buildCountPack({
      packId: 'PACK000001',
      createdAt: '2026-12-03T07:00:00.000Z',
      products,
    });
    const text = JSON.stringify(pack);
    expect(await parseCountPack(text)).toMatchObject({
      ok: true,
      value: { products: [{ genericName: 'Amoxicillin' }] },
    });
    expect(text).not.toMatch(/30000|sellPrice|splittable|SECRET|totalSellable|batches/);
    expect(pack.products[0]).toMatchObject({
      name: 'Amoxyl',
      strength: '500 mg',
      kind: 'medicine',
      barcodes: ['6001'],
      units: [{ level: 'box', name: 'Box', baseQty: 100 }],
    });
  });
});
