import { describe, expect, it } from 'vitest';
import { buildPackIndex, packProductLabel, searchPack } from './pack-search.js';

const unit = [{ level: 'box', name: 'Box', baseQty: 100 }];
const pack = {
  products: [
    {
      id: 'a',
      name: 'Amoxyl',
      strength: '500 mg',
      form: 'capsule',
      kind: 'medicine',
      barcodes: ['6001'],
      units: unit,
    },
    {
      id: 'b',
      name: 'Panadol Extra',
      strength: '500 mg',
      form: 'tablet',
      kind: 'medicine',
      barcodes: ['6002', '6003'],
      units: unit,
    },
    {
      id: 'c',
      name: 'Extra Strength Balm',
      strength: '',
      form: '',
      kind: 'other',
      barcodes: [],
      units: unit,
    },
  ],
};

describe('count pack search on the phone', () => {
  const index = buildPackIndex(pack);

  it('finds a product by any of its barcodes', () => {
    expect(index.byBarcode.get('6003')?.id).toBe('b');
    expect(index.byBarcode.get('9999')).toBeUndefined();
  });

  it('matches words by their start, all words together, and ranks a name that starts with the first word first', () => {
    expect(searchPack(index, 'pan ext').map((p) => p.id)).toEqual(['b']);
    expect(searchPack(index, 'extra').map((p) => p.id)).toEqual(['c', 'b']);
    expect(searchPack(index, 'xyz')).toEqual([]);
    expect(searchPack(index, '  ')).toEqual([]);
  });

  it('works with no pack at all', () => {
    const none = buildPackIndex(null);
    expect(searchPack(none, 'amox')).toEqual([]);
    expect(none.byBarcode.size).toBe(0);
  });

  it('labels a product with its strength', () => {
    expect(packProductLabel(pack.products[0] as never)).toBe('Amoxyl 500 mg');
    expect(packProductLabel(pack.products[2] as never)).toBe('Extra Strength Balm');
  });
});
