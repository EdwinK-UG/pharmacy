import type { IndexedProduct } from './types.js';

/**
 * The frequency the search index is given: the count rounded down to a power of two (0, 1, 2, 4,
 * 8...). The ranking already reads it on a log scale, and the saved index (whose fingerprint
 * includes it) stays reusable from one start to the next until a product moves a whole step.
 */
export function salesFreqOf(sales: number): number {
  return sales < 1 ? 0 : 2 ** Math.floor(Math.log2(sales));
}

// Sell and the offline speech evaluator use the same search document.
export function indexSaleProduct(
  p: {
    id: string;
    brandName: string;
    genericName: string;
    strengthValue?: string;
    strengthUnit?: string;
    dosageForm?: string;
    kind?: string;
    barcodes?: readonly string[];
    synonyms?: readonly string[];
    totalSellableBase: number;
  },
  distinctSales: number,
): IndexedProduct {
  return {
    id: p.id,
    brandName: p.brandName,
    genericName: p.genericName || p.brandName,
    synonyms: [...(p.synonyms ?? [])],
    barcodes: [...(p.barcodes ?? [])],
    strength: p.strengthValue ? p.strengthValue + (p.strengthUnit ?? '') : '',
    dosageForm: p.dosageForm ?? ((p.kind ?? 'medicine') === 'medicine' ? 'tablet' : ''),
    inStock: p.totalSellableBase > 0,
    salesFreq: salesFreqOf(distinctSales),
  };
}
