import { decodeNdaDictionary, type NdaDictionaryFile } from '@dawa/core/nda-dictionary';
import { describe, expect, it } from 'vitest';
import dictionary from './nda-dictionary.json';
import { ndaSearchIndex } from './nda-index.js';

// The real register has about 16,000 words, far more than the test catalogue: a short word like
// "ago" starts dozens of them (review R4-S2). Every product that has a word starting with what was
// typed is a match, wherever that word falls in the alphabet.
describe('NDA register search', () => {
  const entries = decodeNdaDictionary(dictionary as unknown as NdaDictionaryFile);
  const index = ndaSearchIndex(entries);
  const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/);
  const found = (query: string) =>
    index.search(query, entries.length).map((h) => entries[Number(h.productId)]?.brand ?? '');

  it.each([
    ['cef', 'ceftatime'],
    ['ago', 'agosprin'],
    ['ago', 'agotram'],
    ['ago', 'agonal'],
  ])('"%s" finds %s', (query, brand) => {
    expect(found(query).some((b) => words(b)[0] === brand)).toBe(true);
  });

  it('a 3-letter start of a brand always finds that brand', () => {
    const missed: string[] = [];
    for (const query of ['cef', 'ago', 'ami', 'met', 'cip', 'par']) {
      const hits = new Set(found(query));
      for (const e of entries) {
        if (words(e.brand)[0]?.startsWith(query) && !hits.has(e.brand)) missed.push(e.brand);
      }
    }
    expect(missed).toEqual([]);
  });
});
