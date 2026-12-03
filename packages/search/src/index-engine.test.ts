import { describe, expect, it } from 'vitest';
import { PharmacySearchIndex } from './index-engine.js';
import { generateSyntheticProducts, SYNTHETIC_BENCHMARK_QUERIES } from './synthetic.js';

describe('@dawa/search PharmacySearchIndex (20k products)', () => {
  const products = generateSyntheticProducts(20_000);
  const index = new PharmacySearchIndex(products);

  it('indexes 20,000 products and resolves exact barcodes in O(1)', () => {
    expect(index.size).toBe(20_000);
    const hits = index.search('6161100000001');
    expect(hits[0]?.productId).toBe('prod-anchor-pcm-500');
  });

  it('resolves pharmacy synonyms, strengths, and typos', () => {
    expect(index.search('pcm 500')[0]?.productId).toBe('prod-anchor-pcm-500');
    expect(index.search('flagyl 400')[0]?.productId).toBe('prod-anchor-flagyl-400');
    expect(index.search('coartem')[0]?.productId).toBe('prod-anchor-coartem');
    expect(index.search('amox 500')[0]?.productId).toBe('prod-anchor-amox-500');
    // Typo tolerance
    const typoHits = index.search('paracetmol');
    expect(typoHits.length).toBeGreaterThan(0);
    expect(typoHits[0]?.productId).toBe('prod-anchor-pcm-500');
  });

  it('returns hits for all benchmark queries well under 50ms in Node', () => {
    const timings: number[] = [];
    for (const q of SYNTHETIC_BENCHMARK_QUERIES) {
      const t0 = performance.now();
      const hits = index.search(q, 20);
      timings.push(performance.now() - t0);
      expect(hits.length).toBeGreaterThan(0);
    }
    timings.sort((a, b) => a - b);
    const p95 = timings[Math.floor(timings.length * 0.95)] ?? 0;
    expect(p95).toBeLessThan(50);
  });
});

describe('coversAllTokens (Sell "Not in your products" rule, P1c)', () => {
  const idx = new PharmacySearchIndex([
    {
      id: 'amx',
      brandName: 'Amoxil',
      genericName: 'amoxicillin',
      synonyms: [],
      strength: '500mg',
      dosageForm: 'capsule',
      barcodes: [],
      salesFreq: 1,
      inStock: true,
    },
    {
      id: 'pcm',
      brandName: 'Panadol',
      genericName: 'paracetamol',
      synonyms: ['pcm'],
      strength: '500mg',
      dosageForm: 'tablet',
      barcodes: [],
      salesFreq: 1,
      inStock: true,
    },
  ]);

  it.each([
    ['amoxil 500', 'amx'],
    ['pcm 500', 'pcm'],
    ['amoxicillin 500mg', 'amx'],
    ['panadol tablet', 'pcm'],
    ['panadl tabs', 'pcm'],
  ])('"%s" is fully covered by the stocked product', (query, id) => {
    const top = idx.search(query, 3)[0];
    expect(top?.productId).toBe(id);
    expect(top?.coversAllTokens).toBe(true);
  });

  it('"panadol extra" is not covered by a stocked Panadol (the word "extra" is missing)', () => {
    const hits = idx.search('panadol extra', 3);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.coversAllTokens === true)).toBe(false);
  });
});
