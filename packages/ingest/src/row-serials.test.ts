import { describe, expect, it } from 'vitest';
import { rowNumberRemovedFrom, stripRowSerials, stripRowSerialsDetailed } from './normalizers.js';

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
    const mixed = [
      '1 Zedomol',
      '2 in 1 Quillex Gel',
      '3 Brantil',
      '4 x 10 Vorexa',
      '5 Lumet',
      '6 Orlan',
    ];
    expect(stripRowSerials(mixed)).toEqual([
      'Zedomol',
      '2 in 1 Quillex Gel',
      'Brantil',
      '4 x 10 Vorexa',
      'Lumet',
      'Orlan',
    ]);
    expect(stripRowSerials(['5% Dextrose', '10 x 10 Strips', '1g Sachet'])).toEqual([
      '5% Dextrose',
      '10 x 10 Strips',
      '1g Sachet',
    ]);
  });

  it('keeps real leading numbers without a run of row numbers', () => {
    const foley = [
      'Amoxil 500mg Caps',
      '2 Way Foley Catheter 16Fr',
      '3 Way Foley Catheter 18Fr',
      'Gauze Roll',
      'Cotton Wool 500g',
      'Panadol Tabs',
    ];
    expect(stripRowSerials(foley)).toEqual(foley);
    const step = ['1 Step Pregnancy Test', 'Amoxil Caps', 'Cotton Wool', '4 Way Tap'];
    expect(stripRowSerials(step)).toEqual(step);
    const two = ['2 Way Foley Catheter', '3 Way Foley Catheter'];
    expect(stripRowSerials(two)).toEqual(two);
    const twoPlain = ['1 Zedomol Tabs', '2 Quillex Syrup'];
    expect(stripRowSerials(twoPlain)).toEqual(twoPlain);
  });

  it('strips a two-line run only when every number has . ) or -', () => {
    expect(stripRowSerials(['1. Zedomol Tabs', '2. Quillex Syrup'])).toEqual([
      'Zedomol Tabs',
      'Quillex Syrup',
    ]);
  });

  it('strips by position inside a numbered invoice (reaches the positional rule)', () => {
    const r = stripRowSerialsDetailed([
      '5 Alpha',
      '6 Beta',
      '3 Gamma',
      '4 Delta',
      '7 Eps',
      '8 Zeta',
    ]);
    // 3 and 4 are not part of the longest run 5,6,7,8; they match their positions
    expect(r.map((x) => x.text)).toEqual(['Alpha', 'Beta', 'Gamma', 'Delta', 'Eps', 'Zeta']);
    expect(r.every((x) => x.stripped)).toBe(true);
  });

  it('keeps real names even in a small invoice sorted so that they form a run', () => {
    const cases = [
      ['2 Way Foley Catheter 16Fr', '3 Way Foley Catheter 18Fr', '4 Way Tap'],
      [
        '1 Step Pregnancy Test',
        '2 Way Foley Catheter 16Fr',
        '3 Way Foley Catheter 18Fr',
        'Amoxil Caps',
        'Panadol Tabs',
      ],
      ['1 Litre Spirit', '5 Ltr Jik', '20 Pcs Gloves', '24 Bottles Water'],
      ['1 Vial Quillex', '2 Sachets Zedomol', '3 Packs Brantil'],
    ];
    for (const names of cases) expect(stripRowSerials(names)).toEqual(names);
  });

  it.each([
    ['sizes', ['2 Inch Gauze', '4 Inch Crepe', '6 Inch Crepe']],
    ['cm', ['5 cm Crepe', '10 cm Crepe', '15 cm Crepe']],
    ['mm', ['2 mm Suture', '3 mm Suture', '4 mm Suture']],
    ['Fr', ['16 Fr Catheter', '18 Fr Catheter', '20 Fr Catheter']],
    ['counts', ['1 Dozen Gloves', '2 Doz Gloves', '3 Pc Gloves', '4 Pcs Gloves']],
    ['containers', ['1 Ctn Soap', '2 Cartons Soap', '3 Tins Milk']],
    ['dose forms', ['1 Tablet Box', '2 Tablets Box', '3 Capsules Box']],
    ['durations', ['1 Day Pack', '2 Days Pack', '3 Month Plan', '4 Hour Gel']],
    ['sheets and units', ['1 Sheet Dressing', '2 Pieces Lint', '3 Units Strip']],
    ['stars', ['5 Star Soap', '7 Star Soap', '9 Star Soap']],
  ])('keeps the number before a unit word: %s', (_group, names) => {
    expect(stripRowSerials(names)).toEqual(names);
  });

  it.each([
    ['ch', ['14 Ch Tube', '16 Ch Tube', '18 Ch Tube']],
    ['ft', ['6 ft Rope', '8 ft Rope', '10 ft Rope']],
    ['week(s)', ['1 Week Course', '2 Weeks Course', '3 Weeks Course']],
    ['pcs', ['10 Pcs Gloves', '20 Pcs Gloves', '30 Pc Gloves']],
  ])('keeps the number before a unit word: %s (more)', (_group, names) => {
    expect(stripRowSerials(names)).toEqual(names);
  });

  it('still strips a real row-number list after the unit words were added', () => {
    expect(
      stripRowSerials(['12 Amoxicillin Caps 500mg', '13 Zedomol Tabs', '14 Quillex Syrup 100ml']),
    ).toEqual(['Amoxicillin Caps 500mg', 'Zedomol Tabs', 'Quillex Syrup 100ml']);
  });

  it('exposes what was removed, and only while the name is unedited', () => {
    expect(rowNumberRemovedFrom('13 Curamol Tabs', 'Curamol Tabs')).toBe('13 Curamol Tabs');
    expect(rowNumberRemovedFrom('13 Curamol Tabs', 'Curamol Tabs 2')).toBeNull();
    expect(rowNumberRemovedFrom('13 Curamol Tabs', '13 Curamol Tabs')).toBeNull();
    expect(rowNumberRemovedFrom(undefined, 'X')).toBeNull();
  });

  it('leaves a single line alone', () => {
    expect(stripRowSerials(['1 Zedomol Tabs'])).toEqual(['1 Zedomol Tabs']);
    expect(stripRowSerials(['13 Zedomol Tabs'])).toEqual(['13 Zedomol Tabs']);
  });
});
