import { describe, expect, it } from 'vitest';
import {
  candidatesFor,
  confirmedMatches,
  isExactMatch,
  normaliseForm,
  normaliseStrength,
  preselected,
  preselectUnit,
  type MatchProduct,
} from './rx-match.js';

const prod = (id: string, over: Partial<MatchProduct> = {}): MatchProduct => ({
  id,
  brandName: `Brand ${id}`,
  genericName: 'Amoxicillin',
  strengthValue: '500',
  strengthUnit: 'mg',
  dosageForm: 'Capsule',
  units: [
    { level: 'unit', name: 'Capsule', baseQty: 1 },
    { level: 'strip', name: 'Strip', baseQty: 10 },
  ],
  ...over,
});

describe('normalising', () => {
  it('forms and strengths', () => {
    expect(normaliseForm('Tabs.')).toBe('tablet');
    expect(normaliseForm('CAPS')).toBe('capsule');
    expect(normaliseStrength('500 mg')).toBe('500mg');
    expect(normaliseStrength('0.5 g')).toBe('500mg');
    expect(normaliseStrength('500', 'mg')).toBe('500mg');
    expect(normaliseStrength('twice daily')).toBeNull();
  });
});

describe('exact match needs strength AND form', () => {
  const line = { drug: 'Amoxicillin', strength: '500mg', form: 'capsules' };
  it('same strength and form is exact', () => {
    expect(isExactMatch(line, prod('a'))).toBe(true);
  });
  it('a different strength is not exact, however high it ranks', () => {
    expect(isExactMatch(line, prod('b', { strengthValue: '250' }))).toBe(false);
  });
  it('a different form is not exact', () => {
    expect(isExactMatch(line, prod('c', { dosageForm: 'Syrup' }))).toBe(false);
  });
  it('a line with no strength or no form is never exact', () => {
    expect(isExactMatch({ ...line, strength: '' }, prod('a'))).toBe(false);
    expect(isExactMatch({ ...line, form: '' }, prod('a'))).toBe(false);
  });
});

describe('candidates and preselection', () => {
  const line = { drug: 'Amoxicillin', strength: '500mg', form: 'capsules' };
  const products = new Map([
    ['top', prod('top', { strengthValue: '250' })],
    ['right', prod('right')],
  ]);
  it('a top search hit with a different strength is NOT preselected', () => {
    const c = candidatesFor(line, [{ productId: 'top' }], products);
    expect(c[0]?.exact).toBe(false);
    expect(preselected(c)).toBeNull();
  });
  it('the single exact candidate is preselected, listed first, with its unit by form name', () => {
    const c = candidatesFor(line, [{ productId: 'top' }, { productId: 'right' }], products);
    expect(c[0]?.productId).toBe('right');
    expect(preselected(c)?.productId).toBe('right');
    expect(preselected(c)?.unitLevel).toBe('unit');
  });
  it('two exact brands are both left for the pharmacist', () => {
    const two = new Map([
      ['a', prod('a')],
      ['b', prod('b')],
    ]);
    expect(
      preselected(candidatesFor(line, [{ productId: 'a' }, { productId: 'b' }], two)),
    ).toBeNull();
  });
  it('never assumes the smallest unit: a form that names no unit preselects none', () => {
    expect(preselectUnit({ ...line, form: 'pack' }, prod('a'))).toBeNull();
    expect(preselectUnit({ ...line, form: '' }, prod('a'))).toBeNull();
  });
  it('lists at most 5 and skips unknown ids', () => {
    const many = new Map(
      Array.from({ length: 8 }, (_, i) => [`p${String(i)}`, prod(`p${String(i)}`)]),
    );
    const found = [...many.keys(), 'ghost'].map((productId) => ({ productId }));
    expect(candidatesFor(line, found, many)).toHaveLength(5);
  });
});

describe('only confirmed lines reach the cart', () => {
  it('pending, skipped and unit-less lines are dropped', () => {
    const out = confirmedMatches([
      {
        lineNo: 1,
        qty: 21,
        label: 'A',
        state: { kind: 'chosen', productId: 'p1', unitLevel: 'unit' },
      },
      { lineNo: 2, qty: 5, label: 'B', state: { kind: 'pending' } },
      { lineNo: 3, qty: 5, label: 'C', state: { kind: 'skipped' } },
      {
        lineNo: 4,
        qty: 5,
        label: 'D',
        state: { kind: 'chosen', productId: 'p2', unitLevel: null },
      },
    ]);
    expect(out).toEqual([{ lineNo: 1, productId: 'p1', unitLevel: 'unit', qty: 21, label: 'A' }]);
  });
});
