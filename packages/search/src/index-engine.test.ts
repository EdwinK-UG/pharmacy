import { describe, expect, it } from 'vitest';
import { PharmacySearchIndex } from './index-engine.js';
import { generateSyntheticProducts, SYNTHETIC_BENCHMARK_QUERIES } from './synthetic.js';

/**
 * Each query's time once warm, as a till that has been open a while sees it: one warm-up pass (JIT,
 * caches), then every query REPS times, keeping its median. A sample stalled by the scheduler or a
 * GC pause (other suites run in parallel on a 4-CPU runner) then does not decide the result, as it
 * did in one cold pass, where the "p95" of 40 queries is the second-slowest single sample. Returns
 * the p95 of the per-query medians. The 50 ms budget is the same; the strict in-app gate (20k
 * products, main thread throttled 4x) is e2e/performance.spec.ts in the Performance workflow.
 */
function warmQueryP95(
  search: (q: string) => unknown,
  queries: readonly string[],
  clock: () => number = () => performance.now(),
): number {
  const REPS = 7;
  for (const q of queries) search(q);
  const medians = queries.map((q) => {
    const t: number[] = [];
    for (let i = 0; i < REPS; i++) {
      const t0 = clock();
      search(q);
      t.push(clock() - t0);
    }
    t.sort((a, b) => a - b);
    return t[Math.floor(REPS / 2)] ?? Infinity;
  });
  medians.sort((a, b) => a - b);
  return medians[Math.floor(medians.length * 0.95)] ?? Infinity;
}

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
    for (const q of SYNTHETIC_BENCHMARK_QUERIES) {
      expect(index.search(q, 20).length).toBeGreaterThan(0);
    }
    expect(warmQueryP95((q) => index.search(q, 20), SYNTHETIC_BENCHMARK_QUERIES)).toBeLessThan(50);
  });

  it('a sample stalled by the scheduler does not decide the timing', () => {
    // Two of the 40 queries each lose one sample to a 60 ms stall (another suite took the CPU), on
    // whichever run it lands. A scripted clock stands in for the wall clock: each search takes 1 ms,
    // a stalled one 60 ms. So the result is exact, nothing waits, and no index is needed (the 20k
    // index is timed above). A single cold pass over the same script (stall on run 1) reports 60:
    // its "p95" of 40 samples is the second slowest.
    const stalled = new Set(SYNTHETIC_BENCHMARK_QUERIES.slice(0, 2));
    for (const stallOnRun of [1, 2, 5]) {
      let now = 0;
      const runs = new Map<string, number>();
      const search = (q: string) => {
        const n = (runs.get(q) ?? 0) + 1;
        runs.set(q, n);
        now += stalled.has(q) && n === stallOnRun ? 60 : 1;
      };
      expect(warmQueryP95(search, SYNTHETIC_BENCHMARK_QUERIES, () => now)).toBe(1);
    }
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

describe('short words find every product that starts with them (review R4-S2)', () => {
  // 60 brands that all start with "cef" (cefaa, cefab … cefch), more than the 32 words the prefix
  // scan used to stop at: "cef" found only the first 32 in alphabetical order.
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const names = Array.from(
    { length: 60 },
    (_, i) => `Cef${letters[Math.floor(i / 26)] ?? ''}${letters[i % 26] ?? ''}`,
  );
  const idx = new PharmacySearchIndex(
    names.map((brandName, i) => ({
      id: `p${i}`,
      brandName,
      genericName: 'antibiotic',
      synonyms: [],
      strength: '200mg',
      dosageForm: 'tablet',
      barcodes: [],
      salesFreq: 0,
      inStock: true,
    })),
  );

  it('"cef" returns all 60 products, the last in the alphabet included', () => {
    const ids = idx.search('cef', 100).map((h) => h.productId);
    expect(new Set(ids).size).toBe(60);
    expect(ids).toContain('p59');
  });
});
