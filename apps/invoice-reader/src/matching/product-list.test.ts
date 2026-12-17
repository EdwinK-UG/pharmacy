import { describe, expect, it } from 'vitest';
import type { LearnedAlias } from '../model/types.js';
import {
  buildClientProducts,
  buildClientProductsWithReport,
  makeAliasId,
  matchLineToClientList,
  MAX_PRODUCT_LIST_BYTES,
  normalizeSupplierKey,
  parsePackBaseQty,
  parseUntrustedProductTable,
  pruneOrphanedAliases,
} from './product-list.js';

const SYNTHETIC_PRODUCTS_CSV = [
  'Item Code,Product Name,Generic,Strength,Form,Pack Size,Barcode',
  'P-001,Amoxil 500mg Caps,Amoxicillin,500mg,Capsule,10x10,6001234567890',
  'P-002,Panadol 500mg Tabs,Paracetamol,500mg,Tablet,1x100,6001234567891',
  'P-003,Coartem 20/120 Tabs,Artemether/Lumefantrine,20/120mg,Tablet,24s,6001234567892',
  'P-004,Test Suspension 100ml,Amoxicillin,125mg/5ml,Suspension,100ml/5ml,6001234567893',
].join('\n');

describe('parsePackBaseQty', () => {
  it('parses common pharmacy pack notations without concatenating digits', () => {
    expect(parsePackBaseQty('1x100')).toEqual({ value: 100, invalid: false });
    expect(parsePackBaseQty('10x10')).toEqual({ value: 100, invalid: false });
    expect(parsePackBaseQty('2 x 14')).toEqual({ value: 28, invalid: false });
    expect(parsePackBaseQty('10x10x1')).toEqual({ value: 100, invalid: false });
    expect(parsePackBaseQty('100s')).toEqual({ value: 100, invalid: false });
    expect(parsePackBaseQty("100's")).toEqual({ value: 100, invalid: false });
    expect(parsePackBaseQty('30 tabs')).toEqual({ value: 30, invalid: false });
    expect(parsePackBaseQty('Box of 30')).toEqual({ value: 30, invalid: false });
    expect(parsePackBaseQty('Strip 10')).toEqual({ value: 10, invalid: false });
    expect(parsePackBaseQty('100')).toEqual({ value: 100, invalid: false });
    expect(parsePackBaseQty('')).toEqual({ value: null, invalid: false });
  });

  it('treats volume-only liquid packs as 1 bottle in base units, matching DawaTill', () => {
    expect(parsePackBaseQty('100ml')).toEqual({ value: 1, invalid: false });
    expect(parsePackBaseQty('60 ml')).toEqual({ value: 1, invalid: false });
    expect(parsePackBaseQty('100 ML')).toEqual({ value: 1, invalid: false });
    expect(parsePackBaseQty('Bottle 100ml')).toEqual({ value: 1, invalid: false });
    expect(parsePackBaseQty('Btl of 60 ml')).toEqual({ value: 1, invalid: false });
  });

  it('treats strip-only and pack-only counts as unknown so the app asks the person', () => {
    for (const unknown of [
      '10 strips',
      '10 strip',
      '3 packs',
      '3 pack',
      'Box of 10 strips',
      'Box of 3 packs',
      '10x10 strips',
      '2x5 packs',
    ]) {
      expect(parsePackBaseQty(unknown), `expected "${unknown}" to be treated as unknown`).toEqual({
        value: null,
        invalid: true,
      });
    }
  });

  it('rejects mixed liquid ratios and malformed pack strings so the app asks the person', () => {
    for (const bad of ['abc', '10x', '0', '-5', '0ml', '100ml/5ml', '125mg/5ml', '1.5', '0x10']) {
      expect(parsePackBaseQty(bad), `expected "${bad}" to be rejected`).toEqual({
        value: null,
        invalid: true,
      });
    }
  });
});

describe('product list upload, matching, and alias pruning', () => {
  it('parses a synthetic CSV product list, parses 1x100/10x10/24s, and reports unparseable pack sizes', () => {
    const bytes = new TextEncoder().encode(SYNTHETIC_PRODUCTS_CSV);
    const preview = parseUntrustedProductTable('products.csv', bytes);
    expect(preview.headers).toHaveLength(7);
    expect(preview.rows).toHaveLength(4);
    expect(preview.suggestedMapping.productCodeCol).toBe(0);
    expect(preview.suggestedMapping.nameCol).toBe(1);
    expect(preview.suggestedMapping.packBaseQtyCol).toBe(5);

    const { products, invalidPackSizes } = buildClientProductsWithReport(
      preview.rows,
      preview.suggestedMapping,
    );
    expect(products).toHaveLength(4);
    expect(products[0]?.packBaseQty).toBe(100); // 10x10
    expect(products[1]?.packBaseQty).toBe(100); // 1x100 (NOT 1100!)
    expect(products[2]?.packBaseQty).toBe(24); // 24s
    expect(products[3]?.packBaseQty).toBeNull(); // 100ml/5ml rejected
    expect(invalidPackSizes).toEqual([
      {
        rowNumber: 5,
        productCode: 'P-004',
        name: 'Test Suspension 100ml',
        rawValue: '100ml/5ml',
      },
    ]);
  });

  it('rejects files larger than 10 MB', () => {
    const tooBig = new Uint8Array(MAX_PRODUCT_LIST_BYTES + 1);
    expect(() => parseUntrustedProductTable('huge.csv', tooBig)).toThrow(/10 MB/i);
  });

  it('matches by fuzzy catalogue match and prioritises learned supplier aliases', () => {
    const bytes = new TextEncoder().encode(SYNTHETIC_PRODUCTS_CSV);
    const preview = parseUntrustedProductTable('products.csv', bytes);
    const products = buildClientProducts(preview.rows, preview.suggestedMapping);

    const fuzzy = matchLineToClientList(
      { description: 'Amoxicillin 500mg Caps', packText: '10x10', packBaseQty: 100 },
      'Example Supplier Ltd',
      products,
      [],
    );
    expect(fuzzy.bestProduct?.productCode).toBe('P-001');

    const aliasId = makeAliasId('Example Supplier Ltd', 'ALU 20/120 STRIP');
    const aliases: LearnedAlias[] = [
      {
        id: aliasId,
        supplierKey: normalizeSupplierKey('Example Supplier Ltd'),
        normalizedDescription: aliasId.split('::')[1] ?? '',
        productCode: 'P-003',
        updatedAt: '2026-06-01T00:00:00Z',
      },
    ];
    const aliased = matchLineToClientList(
      { description: 'ALU 20/120 STRIP', packText: '24s', packBaseQty: 24 },
      'Example Supplier Ltd',
      products,
      aliases,
    );
    expect(aliased.bestProduct?.productCode).toBe('P-003');
  });

  it('drops orphaned aliases on re-upload and returns the dropped count', () => {
    const aliases: LearnedAlias[] = [
      {
        id: 'sup::amox',
        supplierKey: 'sup',
        normalizedDescription: 'amox',
        productCode: 'P-001',
        updatedAt: '2026-06-01T00:00:00Z',
      },
      {
        id: 'sup::old-item',
        supplierKey: 'sup',
        normalizedDescription: 'old-item',
        productCode: 'P-999',
        updatedAt: '2026-06-01T00:00:00Z',
      },
    ];
    const newProducts = [
      {
        productCode: 'P-001',
        name: 'Amoxil 500mg',
        genericName: 'Amoxicillin',
        strength: '500mg',
        dosageForm: 'Capsule',
        packBaseQty: 100,
        barcodes: [],
      },
    ];
    const { kept, droppedCount } = pruneOrphanedAliases(aliases, newProducts);
    expect(droppedCount).toBe(1);
    expect(kept.map((a) => a.productCode)).toEqual(['P-001']);
  });
});
