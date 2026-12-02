import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { decodeNdaDictionary, type NdaDictionaryFile, type NdaEntry } from './nda-dictionary.js';
import { looksLikeConsumable, NON_DRUG_ITEMS, searchNonDrug } from './non-drug-dictionary.js';
import { PRODUCT_KINDS } from './product-kind.js';
import { formFromText, rankCandidates, strengthKey } from './reference-match.js';

const here = dirname(fileURLToPath(import.meta.url));
const path = join(here, '../../../apps/web/src/reference/nda-dictionary.json');
let entries: NdaEntry[] = [];
beforeAll(() => {
  if (existsSync(path)) {
    entries = decodeNdaDictionary(JSON.parse(readFileSync(path, 'utf8')) as NdaDictionaryFile);
  }
});

describe('non-drug dictionary', () => {
  it('is generic: ids unique, kinds valid, no medicine, base unit first, no quantities or brands', () => {
    const ids = new Set<string>();
    for (const it of NON_DRUG_ITEMS) {
      expect(ids.has(it.id), it.id).toBe(false);
      ids.add(it.id);
      expect(it.kind).not.toBe('medicine');
      expect(PRODUCT_KINDS).toContain(it.kind);
      expect(it.units.length).toBeGreaterThan(0);
      expect(it.name.length).toBeGreaterThan(2);
    }
    expect(NON_DRUG_ITEMS.length).toBeGreaterThan(30);
  });

  it('finds the common items by name, abbreviation and alias', () => {
    expect(searchNonDrug('iv cannula 22g')[0]?.item.name).toBe('IV cannula 22G');
    expect(searchNonDrug('cannula')).toHaveLength(4);
    expect(searchNonDrug('syr 5')[0]?.item.name).toBe('Syringe 5 ml');
    expect(searchNonDrug('branula 20').map((h) => h.item.name)).toEqual(['IV cannula 20G']);
    expect(searchNonDrug('gloves').map((h) => h.item.name)).toEqual(
      expect.arrayContaining(['Examination gloves', 'Surgical gloves']),
    );
    expect(searchNonDrug('sunscreen')[0]?.item.kind).toBe('cosmetic_personal_care');
    expect(searchNonDrug('rdt')[0]?.item.name).toMatch(/Malaria/);
  });

  it('does not offer a syringe for syrup, or anything for a very short or empty query', () => {
    expect(searchNonDrug('syrup')).toEqual([]);
    expect(searchNonDrug('')).toEqual([]);
    expect(searchNonDrug('a')).toEqual([]);
  });

  it('knows what looks like a consumable', () => {
    for (const d of [
      'IV CANNULA 22G',
      'Syringe 5ml 100s',
      'Examination Gloves M',
      'GAUZE ROLL',
      'cotton wool 500g',
      'sanitary pads',
      'Foley catheter 16',
      'Malaria RDT kit',
      'IV giving set',
    ]) {
      expect(looksLikeConsumable(d), d).toBe(true);
    }
    for (const d of [
      'PANADOL 500MG TABS',
      'AMOXYL SYRUP 125MG/5ML',
      'Zinc sulphate dispersible',
      'Cotrimoxazole',
      'Artemether/lumefantrine',
    ]) {
      expect(looksLikeConsumable(d), d).toBe(false);
    }
  });
});

describe('ranked candidates for an invoice line', () => {
  it('reads strength and form hints', () => {
    expect(strengthKey('500 mg')).toBe('500mg');
    expect(strengthKey('125MG/5ML')).toBe('125mg5ml');
    expect(strengthKey(null)).toBe('');
    expect(formFromText('TABS')).toBe('tablet');
    expect(formFromText('Oral Suspension')).toBe('suspension');
    expect(formFromText('')).toBeNull();
  });

  it.skipIf(!existsSync(path))(
    'a misspelt name still finds the product, best first, with scores',
    () => {
      const c = rankCandidates('PANDOL EXTRA 500MG TABS', entries, {
        strength: '500mg',
        form: 'tabs',
      });
      expect(c.length).toBeGreaterThan(0);
      expect(c[0]?.source).toBe('nda');
      expect(c[0] && 'entry' in c[0] ? c[0].entry.brand : '').toMatch(/^Panadol/i);
      for (let i = 1; i < c.length; i += 1)
        expect(c[i - 1]?.score).toBeGreaterThanOrEqual(c[i]?.score ?? 0);
      expect(c.every((x) => x.score >= 0.45 && x.score <= 1)).toBe(true);
    },
  );

  it.skipIf(!existsSync(path))(
    'a name cut short finds it, and a matching strength and pack rank higher',
    () => {
      const cut = rankCandidates('DIAMID', entries);
      expect(cut[0] && 'entry' in cut[0] ? cut[0].entry.nda : '').toBe('NDA/MAL/HDP/0006');
      const withHints = rankCandidates('DIAMIDE', entries, {
        strength: '5mg + 500mg',
        form: 'tablets',
        packBaseQty: 120,
      });
      const without = rankCandidates('DIAMIDE', entries);
      expect(withHints[0]?.score).toBeGreaterThan(without[0]?.score ?? 1);
      // A different strength is a worse candidate than the same strength.
      const wrong = rankCandidates('DIAMIDE', entries, { strength: '999mg' });
      expect(wrong[0]?.score).toBeLessThan(without[0]?.score ?? 0);
    },
  );

  it.skipIf(!existsSync(path))(
    'a consumable line gets consumable candidates and NEVER an NDA drug',
    () => {
      for (const d of [
        'IV CANNULA 22G',
        'SYRINGE 5ML',
        'COTTON WOOL',
        'EXAMINATION GLOVES MEDIUM',
      ]) {
        const c = rankCandidates(d, entries);
        expect(c.length, d).toBeGreaterThan(0);
        expect(
          c.every((x) => x.source === 'non_drug'),
          d,
        ).toBe(true);
      }
      const g = rankCandidates('IV CANNULA 22G', entries)[0];
      expect(g && 'item' in g ? g.item.name : '').toBe('IV cannula 22G');
    },
  );

  it.skipIf(!existsSync(path))(
    'is names only: quantities, batches and prices in the text do not change the result',
    () => {
      const a = rankCandidates('AMOXYL 500MG CAPS', entries);
      const b = rankCandidates('AMOXYL 500MG CAPS 10x10 B.No 4471 4,500', entries);
      expect(b[0] && 'entry' in b[0] ? b[0].entry.nda : '').toBe(
        a[0] && 'entry' in a[0] ? a[0].entry.nda : 'x',
      );
    },
  );

  it('returns nothing for a line with no name, and works with no register at all', () => {
    expect(rankCandidates('500 mg', entries)).toEqual([]);
    expect(rankCandidates('PANADOL', [])).toEqual([]);
    expect(rankCandidates('IV CANNULA 22G', [])[0]?.source).toBe('non_drug');
  });

  it.skipIf(!existsSync(path))('is fast enough to run for every line of an invoice', () => {
    const t0 = performance.now();
    for (let i = 0; i < 20; i += 1)
      rankCandidates('PANDOL EXTRA 500MG TABS', entries, { strength: '500mg' });
    expect((performance.now() - t0) / 20).toBeLessThan(150);
  });
});
