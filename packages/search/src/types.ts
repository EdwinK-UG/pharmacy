export interface IndexedProduct {
  id: string;
  brandName: string;
  genericName: string;
  synonyms: string[];
  strength: string;
  dosageForm: string;
  barcodes: string[];
  /** Branch sales frequency (higher = sold more often). */
  salesFreq: number;
  inStock: boolean;
}

export interface SearchHit {
  productId: string;
  score: number;
  inStock: boolean;
  /** Every typed word matched this product (name, generic, synonym, strength, form, or a close spelling). */
  coversAllTokens?: boolean;
}

export interface ProductSearchEngine {
  search(query: string, limit?: number): SearchHit[];
}
