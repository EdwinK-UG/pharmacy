import { describe, expect, it } from 'vitest';
import type { LearnedAlias } from '../model/types.js';
import {
  buildClientProducts,
  makeAliasId,
  matchLineToClientList,
  MAX_PRODUCT_LIST_BYTES,
  normalizeSupplierKey,
  parseUntrustedProductTable,
  pruneOrphanedAliases,
} from './product-list.js';

const SYNTHETIC_PRODUCTS_CSV = [
  'Item Code,Product Name,Generic,Strength,Form,Pack Size,Barcode',
  'P-001,Amoxil 500mg Caps,Amoxicillin,500mg,Capsule,100,6001234567890',
  'P-002,Panadol 500mg Tabs,Paracetamol,500mg,Tablet,100,6001234567891',
  'P-003,Coartem 20/120 Tabs,Artemether/Lumefantrine,20/120mg,Tablet,24,6001234567892',
].join('\n');

describe('product list upload, matching, and alias pruning', () => {
  it('parses a synthetic CSV product list and guesses columns accurately', () => {
    const bytes = new TextEncoder().encode(SYNTHETIC_PRODUCTS_CSV);
    const preview = parseUntrustedProductTable('products.csv', bytes);
    expect(preview.headers).toHaveLength(7);
    expect(preview.rows).toHaveLength(3);
    expect(preview.suggestedMapping.productCodeCol).toBe(0);
    expect(preview.suggestedMapping.nameCol).toBe(1);
    expect(preview.suggestedMapping.packBaseQtyCol).toBe(5);

    const products = buildClientProducts(preview.rows, preview.suggestedMapping);
    expect(products).toHaveLength(3);
    expect(products[0]?.productCode).toBe('P-001');
    expect(products[0]?.packBaseQty).toBe(100);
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
      'Nile Pharma',
      products,
      [],
    );
    expect(fuzzy.bestProduct?.productCode).toBe('P-001');

    const aliasId = makeAliasId('Nile Pharma', 'ALU 20/120 STRIP');
    const aliases: LearnedAlias[] = [
      {
        id: aliasId,
        supplierKey: normalizeSupplierKey('Nile Pharma'),
        normalizedDescription: aliasId.split('::')[1] ?? '',
        productCode: 'P-003',
        updatedAt: '2026-06-01T00:00:00Z',
      },
    ];
    const aliased = matchLineToClientList(
      { description: 'ALU 20/120 STRIP', packText: '24s', packBaseQty: 24 },
      'Nile Pharma',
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
