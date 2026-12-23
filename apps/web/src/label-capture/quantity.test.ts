import { describe, expect, it } from 'vitest';
import { parseQuantity } from './quantity.js';
const tab = { level: 'piece', name: 'Tablet', baseQty: 1 };
const box = { level: 'carton', name: 'Box (100)', baseQty: 100 };
const strip = { level: 'foil', name: 'Strip (10)', baseQty: 10 };
const units = [box, strip, tab];
const count = (words: string) => parseQuantity(words, units);
describe('spoken physical quantities', () => {
  it('keeps the split for adjustment and one base quantity for opening stock', () => {
    expect(count('three boxes and ten loose tablets')).toEqual({
      line: { unit: tab, count: 310 },
      packs: { unit: box, count: 3 },
      loose: 10,
      total: 310,
      calculation: '3 × 100 + 10 = 310 tablets',
    });
    expect(
      parseQuantity('three boxes and ten loose tablets', [
        { ...box, name: 'Box (24)', baseQty: 24 },
        tab,
      ])?.total,
    ).toBe(82);
    expect(count('two boxes three strips and four loose tablets')?.line).toEqual({
      unit: tab,
      count: 234,
    });
    expect(count('ten tablets plus three boxes')?.total).toBe(310);
  });
  it('matches dimension labels but takes the conversion only from catalogue data', () => {
    for (const name of ['Box (10x10)', 'Box (10 × 10)']) {
      const phrase = 'three boxes and ten loose tablets';
      expect(parseQuantity(phrase, [{ ...box, name }, tab])?.total).toBe(310);
      expect(parseQuantity(phrase, [{ name, level: 'box' }, tab])).toBeNull();
    }
  });
  it('keeps a single pack, handles whole numbers and distinguishes zero', () => {
    expect(count('twenty boxes')?.line).toEqual({ unit: box, count: 20 });
    expect(count('one hundred and fifteen tablets')?.total).toBe(115);
    expect(count('two thousand and twenty four tablets')?.total).toBe(2024);
    expect(count('zero tablets')?.total).toBe(0);
    expect(count('one strip and two tablets')?.total).toBe(12);
  });
  it('does not assume pack sizes, unit levels or matches for unknown products', () => {
    const unknown = [
      { level: 'pack', name: 'Pack / box' },
      { level: 'piece', name: 'Single piece' },
    ];
    expect(parseQuantity('three boxes', unknown)?.line.count).toBe(3);
    expect(parseQuantity('three boxes ten pieces', unknown)).toBeNull();
    expect(parseQuantity('three boxes', [box, { ...box, level: 'case', baseQty: 25 }])).toBeNull();
    expect(parseQuantity('three boxes', [{ ...box, baseQty: 0 }])).toBeNull();
    expect(parseQuantity('three boxes', [{ ...box, baseQty: 999999999 }])).toBeNull();
    expect(parseQuantity('ten tablets', [{ ...tab, name: 'Capsule' }])).toBeNull();
  });
  it.each([
    '',
    'ten',
    '[unk] boxes',
    'one box and',
    'minus two tablets',
    'three boxes and ten loose',
    'three boxes ten loose capsules',
    'one box three boxes',
    'three loose boxes',
    'one point five tablets',
    'ten and five tablets',
    'two two boxes',
    'three boxes plus plus two tablets',
    'three boxes zero tablets',
    'five tablets no six tablets',
    'two boxes [unk]',
    'half a box',
    'and two strips',
    'ten plus tablets',
  ])('refuses incomplete or ambiguous speech %s', (words) => expect(count(words)).toBeNull());
});
