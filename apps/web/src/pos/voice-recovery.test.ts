import { it, expect } from 'vitest';
import {
  matchList,
  missingType,
  reviewByName,
  typeFit,
  unclearName,
  unitFor,
} from './voice-recovery-match.js';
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
const stock = new Map([
  ['Metformin', { ...product('Metformin', 'tablet'), strengthUnit: 'mg', strengthValue: '500' }],
]);
for (const example of [
  'two tablets of metformin 500 mg',
  'metformin 500 mg, two tablets',
  '500 mg metformin, two tablets',
]) {
  it('keeps the same product, quantity and strength for ' + example, () => {
    const rows = matchList(stock, example);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ qty: 2, unit: 'tablet', strength: '500 mg' });
    expect(rows[0]?.choices[0]?.id).toBe('Metformin');
  });
}
it('does not silently substitute an unavailable strength', () => {
  expect(matchList(stock, 'metformin 850 mg, two tablets')[0]?.choices).toHaveLength(0);
});
it('offers a matching brand prefix on manual review only when strength and unit agree', () => {
  const p = { ...product('Panadol Advance', 'tablet'), strengthValue: '500', strengthUnit: 'mg' };
  const inventory = new Map(
    [
      p,
      { ...p, brandName: 'Panadol Extra', strengthValue: '500mg + 65mg', strengthUnit: '' },
      { ...p, brandName: 'Panado Syrup', units: product('Syrup', 'bottle').units },
      { ...p, brandName: 'Panadol Unknown', strengthValue: '' },
    ].map((item) => [item.brandName, item]),
  );
  expect(reviewByName(inventory, 'Panado', '500 mg', 'tablet')).toEqual([p]);
  expect(reviewByName(inventory, 'Panado', '850 mg', 'tablet')).toEqual([]);
  expect(reviewByName(inventory, 'Panado', '500 mg', 'strip')).toEqual([]);
  expect(reviewByName(inventory, 'Pan', '500 mg', 'tablet')).toEqual([]);
});

it('preserves a single insertion or substitution across the bit-mask size limit', () => {
  for (const length of [5, 15, 30, 31, 32, 33]) {
    // Distinct consonants keep the spelling, phone and skeleton representations equal.
    const key = 'bdfgkmnt'.repeat(5).slice(0, length);
    const item = product(key, 'tablet');
    const inventory = new Map([[key, item]]);
    for (const edit of [key + 's', key.slice(0, -1) + 'w', key.slice(0, -1)]) {
      const [row] = matchList(inventory, 'two tablets of ' + edit);
      expect(row?.choices[0]).toBe(item);
      const similarity = 1 - 1 / Math.max(key.length, edit.length);
      expect(row?.confidence).toBeCloseTo(0.95 * similarity + 0.05, 12);
    }
  }
});

it('keeps a truncated name in its family even when the strength is missing', () => {
  const other = { ...product('Matador', 'strip'), strengthValue: '500', strengthUnit: 'mg' };
  const family = product('Panadol Advance', 'strip');
  for (const text of [
    '500 milligrams Panado, one strip.',
    'Panad 500 mg, one strip',
    'one strip of Panado 500 mg',
  ]) {
    const inventory = new Map([
      [family.id, family],
      [other.id, other],
    ]);
    const rows = matchList(inventory, text);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ qty: 1, unit: 'strip', strength: '500 mg', choices: [] });
    const verified = { ...family, strengthValue: '500', strengthUnit: 'mg' };
    expect(
      matchList(
        new Map([
          [family.id, verified],
          [other.id, other],
        ]),
        text,
      )[0],
    ).toMatchObject({ choices: [verified], ambiguous: true });
  }
});

it('offers matching Each stock for review without guessing a conversion', () => {
  const p = { ...product('Metformin HCL 500mg', 'Each'), dosageForm: 'tablet' };
  const cat = new Map([[p.id, p]]);
  const reviewEachProducts = (
    inventory: typeof cat,
    name: string,
    strength: string,
    unit: string,
  ) => matchList(inventory, 'one ' + unit + ' of ' + name + ' ' + strength)[0]?.choices;
  for (const unit of ['tablet', 'strip']) {
    expect(reviewEachProducts(cat, 'Metformin', '500 mg', unit)).toEqual([p]);
    expect(unitFor(p, unit)).toBe('');
    expect(reviewEachProducts(cat, 'Metformin', '850 mg', unit)).toEqual([]);
  }
  expect(reviewEachProducts(cat, 'Metformin', '500 mg', 'bottle')).toEqual([]);
});

it('normalizes named sale levels without mapping Each or guessing between two levels', () => {
  const tab = product('A', ' Tabs. (loose)');
  expect(unitFor(tab, 'tablet')).toBe(tab.units[0]?.level);
  expect(
    unitFor({ ...tab, units: [...tab.units, ...product('B', 'tablet').units] }, 'tablet'),
  ).toBe('');
  expect(unitFor(product('A', 'Each'), 'strip')).toBe('');
});
it('preserves the last measured product when a following quantity is missing', () => {
  const rows = matchList(stock, 'Metformin 500 mg, two tablets, Aspirin 75 mg');
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ name: 'Metformin', qty: 2, unit: 'tablet' });
  expect(rows[1]).toMatchObject({ name: 'Aspirin', qty: 0, unit: '' });
});
it('flags a quantity homophone for review after an explicit measurement', () => {
  expect(matchList(stock, 'Metformin 500 mg to tablets')[0]).toMatchObject({
    qty: 2,
    unit: 'tablet',
    inferred: true,
  });
});
it('puts the plain product that carries the name before mixtures and other brands', () => {
  const shelf = [
    { ...product('Zentacid DSR', 'capsule'), genericName: 'Omeprazole + Domperidone' },
    { ...product('Ocimax', 'capsule'), genericName: 'Omeprazole' },
    { ...product('Omeprazole Caps 100s', 'each'), dosageForm: 'Capsule' },
  ];
  const [row] = matchList(new Map(shelf.map((p) => [p.id, p])), 'ten capsules of omeprazole');
  expect(row?.choices.map((p) => p.id)).toEqual(['Omeprazole Caps 100s', 'Ocimax', 'Zentacid DSR']);
});
it('understands dozens and an inhaler named before its unit', () => {
  const shelf = new Map([
    ['Metformin', product('Metformin', 'tablet')],
    ['Salbutamol Inhaler', product('Salbutamol Inhaler', 'inhaler')],
  ]);
  const counts = (text: string) => matchList(shelf, text).map((r) => [r.qty, r.unit]);
  expect(counts('A dozen tablets of metformin')).toEqual([[12, 'tablet']]);
  expect(counts('metformin, half a dozen tablets')).toEqual([[6, 'tablet']]);
  expect(counts('One salbutamol inhaler')).toEqual([[1, 'inhaler']]);
  expect(counts('Two salbutamol inhalers, two tablets of metformin')).toEqual([
    [2, 'inhaler'],
    [2, 'tablet'],
  ]);
});
it('names the type that was heard when a product does not have it', () => {
  const plain = product('Glucophage 500mg', 'tablet'),
    slow = product('Glucophage XR 500mg', 'tablet');
  expect(missingType(plain, 'Glucophage XR')).toBe('XR');
  expect(missingType(slow, 'Glucophage XR')).toBe('');
  expect(missingType(plain, 'Glucophage')).toBe('');
  expect(typeFit(slow, 'glucophagex are')).toBeGreaterThan(typeFit(plain, 'glucophagex are'));
  expect(typeFit(plain, 'glucophage')).toBeGreaterThan(typeFit(slow, 'glucophage'));
  const fit = (name: string) => typeFit(product(name, 'each'), 'Hydrocortisone cream');
  expect(fit('Hydrocortisone Cream 15g')).toBeGreaterThan(fit('Hydrocortisone 10mg Tabs'));
});
it('asks for a check when the heard name is nothing like the product', () => {
  const named = (name: string, more: Partial<PosProductRecord> = {}) => ({
    ...product(name, 'tablet'),
    ...more,
  });
  expect(unclearName(named('Fluoxetine 20mg'), 'Finomec')).toBe(true);
  expect(unclearName(named('Vitamin B6 50mg 100s'), 'Viagra')).toBe(true);
  expect(unclearName(named('Fluoxetine 20mg'), 'Fluoxetin')).toBe(false);
  expect(unclearName(named('Furosemide 40mg'), 'furosimide tablets')).toBe(false);
  // The generic name or another name of the product counts as well.
  expect(unclearName(named('Lasix 40mg', { genericName: 'Furosemide' }), 'furosemide')).toBe(false);
  expect(unclearName(named('Brufen 400mg', { synonyms: ['Ibuprofen'] }), 'ibuprofen')).toBe(false);
  // Short names, spelled letters, numbers in a name and types do not make a name unclear.
  expect(unclearName(named('HCT'), 'HCT')).toBe(false);
  expect(unclearName(named('Atenolol 50mg'), 'A 10-olol')).toBe(false);
  expect(unclearName(named('Panadol Advance 500mg'), 'Panadol')).toBe(false);
  expect(unclearName(named('Ferrous + Folic acid 1000s'), 'ferrous and folic acid')).toBe(false);
  // Nothing was heard as a name, so there is nothing to compare.
  expect(unclearName(named('Fluoxetine 20mg'), '')).toBe(false);
});
