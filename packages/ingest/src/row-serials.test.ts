import { describe, expect, it } from 'vitest';
import { stripRowSerials } from './normalizers.js';

describe('stripRowSerials', () => {
  it('strips a sequence 1..N', () => {
    expect(stripRowSerials(['1 Zedomol Tabs', '2 Quillex Syrup', '3 Brantil Cream'])).toEqual([
      'Zedomol Tabs',
      'Quillex Syrup',
      'Brantil Cream',
    ]);
  });

  it('strips when rows were missed (gaps)', () => {
    expect(stripRowSerials(['2 Zedomol Tabs', '5 Quillex Syrup', '13 Brantil Cream'])).toEqual([
      'Zedomol Tabs',
      'Quillex Syrup',
      'Brantil Cream',
    ]);
  });

  it('strips numbers with . ) or - after them', () => {
    expect(stripRowSerials(['1. Zedomol Tabs', '2) Quillex Syrup', '3- Brantil Cream'])).toEqual([
      'Zedomol Tabs',
      'Quillex Syrup',
      'Brantil Cream',
    ]);
  });

  it('strips by position when the sequence is broken by a misread', () => {
    expect(stripRowSerials(['1 Zedomol', '2 Quillex', '3 Brantil', '2 Vorexa', '5 Lumet'])).toEqual(
      ['Zedomol', 'Quillex', 'Brantil', '2 Vorexa', 'Lumet'],
    );
  });

  it('keeps names that start with digits when there is no sequence', () => {
    const names = ['3TC Combo Tabs', '5 Fenwick Drops', '2 in 1 Gel', '7 Orlan Syrup'];
    expect(stripRowSerials(names)).toEqual(names);
  });

  it('keeps strengths and packs', () => {
    const names = [
      '1 g Zedomol Powder',
      '2 mg Quillex',
      '3 ml Brantil Drops',
      '4 % Glucose Soln',
      '5 x 10 Vorexa',
    ];
    expect(stripRowSerials(names)).toEqual(names);
    const mixed = ['1 Zedomol', '2 in 1 Quillex Gel', '3 Brantil', '4 x 10 Vorexa'];
    expect(stripRowSerials(mixed)).toEqual([
      'Zedomol',
      '2 in 1 Quillex Gel',
      'Brantil',
      '4 x 10 Vorexa',
    ]);
    expect(stripRowSerials(['5% Dextrose', '10 x 10 Strips', '1g Sachet'])).toEqual([
      '5% Dextrose',
      '10 x 10 Strips',
      '1g Sachet',
    ]);
  });

  it('leaves a single line alone', () => {
    expect(stripRowSerials(['1 Zedomol Tabs'])).toEqual(['1 Zedomol Tabs']);
    expect(stripRowSerials(['13 Zedomol Tabs'])).toEqual(['13 Zedomol Tabs']);
  });
});
