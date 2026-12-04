import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeNdaDictionary, type NdaDictionaryFile, type NdaEntry } from '@dawa/core/reference';
import { beforeAll, describe, expect, it } from 'vitest';
import { matchInvoiceLine, type MatchableProduct } from './matcher.js';
import { normalizeDescriptionKey } from './normalizers.js';

const here = dirname(fileURLToPath(import.meta.url));
const dictPath = join(here, '../../../apps/web/src/reference/nda-dictionary.json');
let entries: NdaEntry[] = [];
beforeAll(() => {
  if (existsSync(dictPath)) {
    entries = decodeNdaDictionary(JSON.parse(readFileSync(dictPath, 'utf8')) as NdaDictionaryFile);
  }
});

const catalogue: MatchableProduct[] = [
  {
    id: 'p-para',
    brandName: 'Parafast tabs',
    genericName: 'Paracetamol',
    strength: '500mg',
    dosageForm: 'tablet',
    barcodes: [],
    units: [{ level: 'box', baseQty: 100, name: 'Box' }],
  },
];

describe('matchInvoiceLine with reference data (reader improvement 2c)', () => {
  it('is unchanged without reference data: no suggestions', () => {
    const m = matchInvoiceLine({
      description: 'PARAFAST TABS',
      packBaseQty: 100,
      catalogue,
      aliases: [],
    });
    expect(m.suggestions).toEqual([]);
    expect(m.bestMatch?.productId).toBe('p-para');
  });

  it('a learned supplier alias wins first and hides every suggestion', () => {
    const m = matchInvoiceLine({
      supplierId: 's1',
      description: 'LYDIA PILLS',
      packBaseQty: 1,
      catalogue,
      aliases: [
        {
          supplierId: 's1',
          normalizedDescription: normalizeDescriptionKey('LYDIA PILLS'),
          productId: 'p-para',
          unitLevel: 'box',
        },
      ],
      reference: { ndaEntries: entries },
    });
    expect(m.bestMatch).toMatchObject({ source: 'alias', productId: 'p-para' });
    expect(m.suggestions).toEqual([]);
  });

  it('a confident catalogue hit wins and hides the suggestions', () => {
    const m = matchInvoiceLine({
      description: 'PARACETAMOL 500MG TABS',
      packBaseQty: 100,
      catalogue,
      aliases: [],
      reference: { ndaEntries: entries },
    });
    expect(m.bestMatch?.productId).toBe('p-para');
    expect(m.bestMatch?.score).toBeGreaterThanOrEqual(0.8);
    expect(m.suggestions).toEqual([]);
  });

  it('a line the catalogue cannot settle gets NDA suggestions, never a best match', () => {
    if (entries.length === 0) return; // dictionary not present in this checkout
    const m = matchInvoiceLine({
      description: 'AMOXICILLIN 500MG CAPS',
      packBaseQty: 100,
      catalogue,
      aliases: [],
      reference: { ndaEntries: entries },
    });
    expect(m.bestMatch).toBeNull();
    expect(m.suggestions.length).toBeGreaterThan(0);
    expect(m.suggestions.every((s) => s.source === 'nda')).toBe(true);
    expect(m.suggestions[0]?.label.toLowerCase()).toMatch(/amox/);
    const scores = m.suggestions.map((s) => s.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  it('a consumable-looking line gets the non-drug list, not an NDA drug', () => {
    const m = matchInvoiceLine({
      description: 'IV CANNULA 22G',
      packBaseQty: 1,
      catalogue: [],
      aliases: [],
      reference: { ndaEntries: entries },
    });
    expect(m.bestMatch).toBeNull();
    expect(m.suggestions.length).toBeGreaterThan(0);
    expect(m.suggestions.every((s) => s.source === 'non_drug')).toBe(true);
  });

  it('a medium-confidence catalogue hit keeps its place and the suggestions follow it', () => {
    const m = matchInvoiceLine({
      description: 'PARAFAST',
      packBaseQty: 100,
      catalogue,
      aliases: [],
      reference: { ndaEntries: entries },
    });
    // Catalogue candidates are listed separately and are always ahead of reference suggestions.
    expect(m.candidates[0]?.productId).toBe('p-para');
  });

  it('respects the suggestion limit', () => {
    if (entries.length === 0) return;
    const m = matchInvoiceLine({
      description: 'PARACETAMOL',
      packBaseQty: 1,
      catalogue: [],
      aliases: [],
      reference: { ndaEntries: entries, limit: 2 },
    });
    expect(m.suggestions.length).toBeLessThanOrEqual(2);
  });
});
