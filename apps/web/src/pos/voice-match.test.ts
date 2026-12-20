import { it, expect } from 'vitest';
import { orders, ranked, unitFor, matchList, needsRetry, merge } from './voice-match.js';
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
it('uses unit-compatible catalogue names and flags inferred units', () => {
  const p = product('Example Inj 20mg', 'Vial');
  const products = new Map([[p.id, p]]);
  const lines = matchList(products, 'one via of Example');
  expect(lines[0]?.inferred).toBe(true);
  expect(lines[0]?.choices[0]).toBe(p);
  expect(needsRetry(lines)).toBe(false);
  expect(needsRetry(matchList(products, 'two bottles of'))).toBe(true);
});
it('flags phonetic twins even on a literal match', () => {
  const products = ['Karo', 'Caro'].map((n) => product(n, 'Tablet'));
  const row = matchList(new Map(products.map((p) => [p.id, p])), 'two tablets of Karo')[0];
  expect(row?.ambiguous).toBe(true);
  expect(row?.choices).toHaveLength(2);
});
it('does not splice disagreeing quantities across passes', () => {
  const a = { qty: 1, unit: 'tube', confidence: 0.9, gap: 0.1 };
  const b = { ...a, confidence: 0.2 };
  expect(merge([a, b], [{ ...b, qty: 2 }, a])).toEqual([a, b]);
  expect(merge([a, b], [b, a])).toEqual([a, a]);
});
