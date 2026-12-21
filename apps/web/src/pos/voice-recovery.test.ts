import { it, expect } from 'vitest';
import { matchList } from './voice-recovery-match.js';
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
