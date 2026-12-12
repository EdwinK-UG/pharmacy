import { describe, expect, it } from 'vitest';
import { productsByBarcode, searchProducts, type WsProduct } from './data.js';

function product(id: string, brandName: string, barcodes: string[], sellableBase = 10): WsProduct {
  return {
    id,
    brandName,
    regClass: 'OTC',
    units: [],
    batches: [],
    priceBreaks: [],
    genericName: '',
    strengthLabel: '',
    dosageForm: 'tablet',
    sellableBase,
    barcodes,
    haystack: `${brandName} tablet`.toLowerCase(),
  };
}

const products = [
  product('p1', 'Amoxil 500', ['6001234567890']),
  product('p2', 'Panadol', ['5012345678900', '05012345678900']),
  product('p3', 'Paracetamol 6001234567890 strip', []),
];

describe('wholesale search by barcode (review R4-S4)', () => {
  it('a whole barcode, as a USB scanner types it, finds its product first', () => {
    expect(searchProducts(products, '6001234567890').map((p) => p.id)).toEqual(['p1']);
    expect(searchProducts(products, ' 5012345678900 ').map((p) => p.id)).toEqual(['p2']);
  });

  it('a GS1 pack code is read down to its product barcode', () => {
    // (01) GTIN-14 of EAN-13 6001234567890, (17) expiry, (10) batch.
    expect(productsByBarcode(products, '01060012345678901727123110B123').map((p) => p.id)).toEqual([
      'p1',
    ]);
  });

  it('names still search as before, and an unknown code finds nothing by barcode', () => {
    expect(searchProducts(products, 'amox').map((p) => p.id)).toEqual(['p1']);
    expect(productsByBarcode(products, '4000000000000')).toEqual([]);
    // Digits that are not a whole barcode still match a name that contains them.
    expect(searchProducts(products, '600123').map((p) => p.id)).toEqual(['p3']);
  });
});
