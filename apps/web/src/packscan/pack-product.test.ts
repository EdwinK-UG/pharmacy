import { describe, expect, it } from 'vitest';
import type { OcrLine } from './pack-extract.js';
import {
  productQueries,
  scoreCandidate,
  strengthsIn,
  suggestProducts,
  type ProductCandidate,
  type ProductSearchDeps,
} from './pack-product.js';

const CAT: ProductCandidate[] = [
  {
    kind: 'product',
    id: 'p-pcm',
    brand: 'Panadol',
    generic: 'Paracetamol',
    strengthText: '500 mg',
  },
  { kind: 'product', id: 'p-amx', brand: 'Amoxil', generic: 'Amoxicillin', strengthText: '500mg' },
];
const NDA: ProductCandidate[] = [
  {
    kind: 'nda',
    id: 'NDA/1',
    brand: 'Coartem',
    generic: 'Artemether/Lumefantrine',
    strengthText: '20/120 mg',
  },
  {
    kind: 'nda',
    id: 'NDA/2',
    brand: 'Panadol Extra',
    generic: 'Paracetamol',
    strengthText: '500mg',
  },
  { kind: 'nda', id: 'NDA/3', brand: 'Panadol', generic: 'Paracetamol', strengthText: '500mg' },
];
const has = (q: string, c: ProductCandidate) =>
  `${c.brand} ${c.generic}`
    .toLowerCase()
    .split(/[\s/]+/)
    .some((w) => q.toLowerCase().includes(w.slice(0, 5)));
const deps: ProductSearchDeps = {
  searchCatalogue: (q) => Promise.resolve(CAT.filter((c) => has(q, c))),
  searchNda: (q) => Promise.resolve(NDA.filter((c) => has(q, c))),
};
const lines = (...t: string[]): OcrLine[] =>
  t.map((text, i) => ({ text, confidence: 0.9, x: 0, y: i * 30, width: 200, height: 40 - i * 4 }));

describe('pack product suggestion', () => {
  it('reads strengths however they are spaced', () => {
    expect([...strengthsIn('PANADOL 500 MG and 5ML 0.5 g')].sort()).toEqual([
      '0.5g',
      '500mg',
      '5ml',
    ]);
  });

  it('prefers the shop catalogue and the strength printed on the pack', async () => {
    const r = await suggestProducts(
      lines('PANADOL', 'Paracetamol Tablets BP 500 mg', 'B.No. A12 EXP 06/2027'),
      deps,
    );
    expect(r[0]).toMatchObject({ kind: 'product', id: 'p-pcm' });
    expect(r.some((s) => s.id === 'NDA/3')).toBe(false); // the NDA twin of a catalogue product is hidden
  });

  it('falls back to the NDA register when the shop does not stock it', async () => {
    const r = await suggestProducts(lines('COARTEM', 'Artemether 20mg Lumefantrine 120mg'), deps);
    expect(r[0]).toMatchObject({ kind: 'nda', id: 'NDA/1' });
  });

  it('a wrong strength is a different product', () => {
    const c = CAT[0] as ProductCandidate;
    expect(scoreCandidate('PANADOL 500 mg', c)).toBeGreaterThan(
      scoreCandidate('PANADOL 1000 mg', c),
    );
  });

  it('tolerates a one-letter OCR slip in the brand', () => {
    expect(scoreCandidate('PANAD0L 500mg', { ...(CAT[0] as ProductCandidate) })).toBeGreaterThan(
      0.4,
    );
  });

  it('suggests nothing for text that is not a product, and never batch rows', async () => {
    expect(await suggestProducts(lines('Store below 30 C', 'B.No. X1 EXP 06/2027'), deps)).toEqual(
      [],
    );
    expect(productQueries(lines('PANADOL', 'B.No. X1', 'EXP 06/2027'))).toEqual(['PANADOL']);
  });
});
