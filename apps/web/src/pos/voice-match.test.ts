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

it('orders omitted strengths by 90-day sales, without allowing sales to defeat a specified strength', () => {
  const a = {
    ...product('Metformin', 'Tablet'),
    id: 'a',
    strengthValue: '500',
    strengthUnit: 'mg',
    sales90Days: 2,
  };
  const b = { ...a, id: 'b', strengthValue: '850', sales90Days: 5 };
  const c = { ...a, id: 'c', brandName: 'Metroformin', strengthValue: '960', sales90Days: 999 };
  const products = new Map([a, b, c].map((p) => [p.id, p]));
  const lines = matchList(
    products,
    'Two tablets of metformin, three tablets of metformin five hundred milligrams and one tablet of metformin 960 mg',
  );
  expect(lines).toHaveLength(3);
  expect(lines[0]?.choices[0]).toBe(b);
  expect(lines[0]?.ambiguous).toBe(true);
  expect(lines[1]?.choices).toEqual([a]);
  expect(lines[2]?.choices).toEqual([]);
  expect(needsRetry(lines)).toBe(true);
  const unprompted = matchList(
    products,
    'Two tablets of metformin, three tablets of metformin and one tablet of metformin',
  );
  const chosen = merge(lines, unprompted);
  expect(chosen[1]?.strength).toBe('500 mg');
  expect(chosen[2]?.uncertain).toBe(true);
  expect(chosen[2]?.choices).toEqual([]);
});
it('leaves quantity missing when only a strength is spoken', () => {
  const p = product('Metformin 500mg', 'Tablet');
  const lines = matchList(new Map([[p.id, p]]), '500 milligrams of metformin');
  expect(lines[0]?.qty).toBe(0);
  expect(lines[0]?.strength).toBe('500 mg');
  expect(lines[0]?.choices).toEqual([p]);
});
it('keeps decimal strength and identifies catalogue forms joined directly to a number', () => {
  const p = product('Testmed Tabs0.5mg', 'Tablet');
  const row = matchList(new Map([[p.id, p]]), 'one tablet of .5 mg Testmed')[0];
  expect(row?.strength).toBe('0.5 mg');
  expect(row?.choices).toEqual([p]);
});
it('does not split concentration units into an extra order', () => {
  const p = product('Example 100 units/ml', 'Vial');
  const rows = matchList(new Map([[p.id, p]]), 'one vial of example 100 units per ml');
  expect(rows).toHaveLength(1);
  expect(rows[0]?.strength).toBe('100 unit/1 ml');
  expect(rows[0]?.choices).toEqual([p]);
});
