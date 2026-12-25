import { describe, it, expect } from 'vitest';
import { lineValues, readStockSpeech, resolveStockLine, stockGrammar } from './stock-speech.js';

const tablet = { level: 'piece', name: 'Tablet', baseQty: 1 };
const box = { level: 'box', name: 'Box (100)', baseQty: 100 };
const product = {
  id: 'a',
  name: 'Panadol',
  genericName: 'Paracetamol',
  strength: '500 mg',
  form: 'tablet',
  units: [tablet, box],
  barcodes: [],
};
const other = {
  ...product,
  id: 'b',
  name: 'Paracetamol',
  units: [tablet, { ...box, baseQty: 24, name: 'Box (24)' }],
};
const words =
  'paracetamol five hundred milligrams three boxes and ten loose tablets batch p four eight expiry december twenty twenty eight';
const parse = (s: string) => resolveStockLine(readStockSpeech(s, [product]), product.id);

describe('one spoken stock line', () => {
  it('takes a typed count when the spoken unit is not one of the product’s', () => {
    const each = { ...product, units: [{ level: 'piece', name: 'Each', baseQty: 1 }] };
    const said = readStockSpeech(
      words.replace('three boxes and ten loose tablets', 'ninety tablets'),
      [each],
    );
    // "Each" may be a tablet or a tin of 100: the count is not carried over.
    expect(resolveStockLine(said, 'a')).toBeNull();
    expect(resolveStockLine(said, 'a', { level: 'piece', count: '2' })?.count).toMatchObject({
      total: 2,
      line: { count: 2 },
    });
    for (const count of ['', '0', '-3', '1.5', 'ten'])
      expect(resolveStockLine(said, 'a', { level: 'piece', count })).toBeNull();
    expect(resolveStockLine(said, 'a', { level: 'box', count: '2' })).toBeNull();
    // In a product with packs, the unit's own size is used.
    const boxes = resolveStockLine(readStockSpeech(words, [product]), 'a', {
      level: 'box',
      count: '4',
    });
    expect(boxes?.count).toMatchObject({ total: 400, packs: { count: 4 } });
  });
  it('resolves a generic through the catalogue, never the demo answer', () => {
    const result = parse(words);
    if (!result) throw new Error('Missing spoken count');
    expect(lineValues(result)).toMatchObject({
      batch: 'P48',
      expiry: '12/2028',
      qty: '310',
      unitLevel: 'piece',
      quantityBoundToUnit: true,
    });
    expect(
      parse(
        'Paracetamol 500 mg, three boxes and ten loose tablets, batch P48, expiry December 2028',
      )?.iso,
    ).toBe('2028-12-31');
    expect(parse(words.replace('p four eight', 'b four eight'))?.batch).toBe('B48');
    expect(parse(words.replace('p four eight', 'papa zero four eight'))?.batch).toBe('P048');
    expect(parse(words.replace('p four eight', 'p forty eight'))?.batch).toBe('P48');
    expect(
      parse(
        words
          .replace('paracetamol', 'panadol')
          .replace('three boxes and ten loose tablets', 'two boxes'),
      )?.count.line.count,
    ).toBe(2);
  });
  it('requires a choice even when a brand and generic collide, then recalculates', () => {
    const result = readStockSpeech(words, [
      product,
      other,
      { ...other, id: 'c', strength: '250 mg' },
    ]);
    expect(result.candidates.map((p) => p.id)).toEqual(['a', 'b']);
    expect(resolveStockLine(result, '')).toBeNull();
    expect(resolveStockLine(result, 'c')).toBeNull();
    expect(resolveStockLine(result, 'a')?.count.total).toBe(310);
    expect(resolveStockLine(result, 'b')?.count.total).toBe(82);
  });
  it('handles other strengths, labels, units and expiry days', () => {
    const p = { ...product, name: 'Ibuprofen', genericName: 'Ibuprofen', strength: '200mg' };
    const result = readStockSpeech(
      'ibuprofen two hundred milligrams one box and six tablets lot bravo five two expires fifteen june twenty thirty',
      [p],
    );
    expect(resolveStockLine(result, 'a')).toMatchObject({
      iso: '2030-06-15',
      batch: 'B52',
      count: { total: 106 },
    });
    expect(stockGrammar([p])).toContain('ibuprofen');
    expect(stockGrammar([p])).not.toContain('paracetamol');
    expect(parse(words.replace('p four eight', 'alpha one dash zero four slash two'))?.batch).toBe(
      'A1-04/2',
    );
  });
  it('finds an imported product whose strength is only in its name', () => {
    const imported = (id: string, name: string, unit = 'Each') => ({
      ...product,
      id,
      name,
      genericName: null,
      strength: '',
      form: '',
      units: [{ level: 'each', name: unit, baseQty: 1 }],
    });
    const list = [
      imported('a', 'Paracetamol 500mg Tabs 100s'),
      imported('b', 'Paracetamol-500 mg (India)', 'Tablet'),
      imported('c', 'Paracetamol 250mg Tabs'),
      imported('g', 'Paracetamol Tabs (Pol) 500mgs'),
      imported('d', 'Paracetamol 500mg/5ml Syrup'),
      imported('e', 'Paracetamol 500mg + Caffeine 65mg'),
      imported('f', 'Paracetamol Extra 500mg'),
    ];
    const pieces = words.replace('three boxes and ten loose tablets', 'thirty pieces');
    const result = readStockSpeech(pieces, list);
    expect(result.candidates.map((p) => p.id)).toEqual(['a', 'b', 'g']);
    expect(resolveStockLine(result, 'a')?.count.total).toBe(30);
    // Each may be a box or a tablet: the record does not say.
    const tablets = words.replace('three boxes and ten loose tablets', 'thirty tablets');
    expect(resolveStockLine(readStockSpeech(tablets, list), 'a')).toBeNull();
    expect(resolveStockLine(readStockSpeech(tablets, list), 'b')?.count.total).toBe(30);
  });
  it.each([
    'paracetamol',
    '[unk] five hundred milligrams',
    'paracetamol two hundred milligrams',
    'paracetamol five hundred grams',
    'paracetamol five hundred micrograms',
    'paracetamol extra five hundred milligrams',
    'para five hundred milligrams',
  ])('does not infer product or dose for %s', (prefix) => {
    expect(() => parse(words.replace('paracetamol five hundred milligrams', prefix))).toThrow();
  });
  it.each([
    ['three', '[unk]'],
    ['tablets', 'capsules'],
    ['p four eight', '[unk] four eight'],
    ['december', 'thirty one february'],
    ['december', '[unk]'],
    ['three boxes and ten loose tablets', 'zero tablets'],
    ['four eight', 'four no five'],
  ])('leaves invalid readings unconfirmed for %s', (find, replacement) => {
    expect(parse(words.replace(find, replacement))).toBeNull();
  });
  it('rejects repeated, out-of-order or unlabelled sections', () => {
    expect(() => parse(words + ' ' + words)).toThrow();
    expect(() => parse(words.replace('batch', ''))).toThrow();
    expect(() => parse(words.replace('expiry', 'batch'))).toThrow();
  });
});
