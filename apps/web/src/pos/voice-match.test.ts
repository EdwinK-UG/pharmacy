import { it, expect } from 'vitest';
import { orders, ranked, unitFor } from './voice-match.js';
import type { PosProductRecord } from './RetailPos.js';
const product = (brandName: string, name: string): PosProductRecord => ({
  brandName,
  id: brandName,
  genericId: null,
  genericName: '',
  synonyms: [],
  strengthValue: '',
  strengthUnit: '',
  dosageForm: '',
  regClass: 'OTC',
  units: [{ name, level: name, baseQty: 1, splittable: true, sellPriceUgx: 50 }],
  barcodes: [],
  batches: [],
  totalSellableBase: 20,
});
it('keeps continuous lines in order including repeats and missing names', () => {
  expect(orders('Two strips of Panadol, 10 tablets metformin and a bottle of Benylin.')).toEqual([
    { name: 'Panadol', unit: 'strip', qty: 2 },
    { name: 'metformin', unit: 'tablet', qty: 10 },
    { name: 'Benylin', unit: 'bottle', qty: 1 },
  ]);
  expect(orders('two bottles of')).toEqual([{ name: '', unit: 'bottle', qty: 2 }]);
  expect(orders('three tablets of aspirin '.repeat(10))).toHaveLength(10);
});
it('suggests from the actual inventory without substituting another unit', () => {
  const a = product('Artesun Inj 30mg', 'Vial'),
    b = product('Panadol', 'Tablet');
  const products = new Map([
    [a.id, a],
    [b.id, b],
  ]);
  expect(ranked(products, 'atasone', 'vial')[0]).toBe(a);
  expect(ranked(products, '', 'vial')).toEqual([]);
  expect(unitFor(a, 'vial')).toBe('Vial');
  expect(unitFor(b, 'strip')).toBe('');
});
