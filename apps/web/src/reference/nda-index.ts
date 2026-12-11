import type { NdaEntry } from '@dawa/core/nda-dictionary';
import { PharmacySearchIndex } from '@dawa/search';

/** The search index over the NDA register: a product's id is its place in `entries`. */
export function ndaSearchIndex(entries: readonly NdaEntry[]): PharmacySearchIndex {
  return new PharmacySearchIndex(
    entries.map((e, i) => ({
      id: String(i),
      brandName: e.brand,
      genericName: e.generic,
      synonyms: [e.nda],
      strength: e.strengthText,
      dosageForm: e.form ?? '',
      barcodes: [],
      salesFreq: 0,
      // The search gives "in stock" a small lead on a tie: here that is "in the current register", so
      // a registration the NDA still lists is offered before an older one with the same name.
      inStock: e.inCurrentRegister,
    })),
  );
}
