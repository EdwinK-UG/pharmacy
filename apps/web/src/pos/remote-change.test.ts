import { describe, expect, it } from 'vitest';
import { remoteCatalogueEffect } from './remote-change.js';

const change = (opTypes: string[], productIds: string[] = [], batchIds: string[] = []) => ({
  opTypes,
  productIds,
  batchIds,
});

describe('remoteCatalogueEffect (R3-M4)', () => {
  it('a sale, a receipt, a count or a batch status from another device only moves stock', () => {
    expect(remoteCatalogueEffect(change(['sale.completed'], ['p1'], ['b1']))).toBe('stock');
    expect(remoteCatalogueEffect(change(['grn.posted', 'batch.received'], ['p1'], ['b2']))).toBe(
      'stock',
    );
    expect(remoteCatalogueEffect(change(['batch.status_changed'], [], ['b1']))).toBe('stock');
    expect(remoteCatalogueEffect(change(['wholesale.invoice_issued'], ['p1'], ['b1']))).toBe(
      'stock',
    );
  });

  it('a product, unit (price), barcode or generic edit, or a restore, is a catalogue edit', () => {
    for (const t of [
      'product.upserted',
      'product.discontinued',
      'product_unit.upserted',
      'product_barcode.upserted',
      'generic.upserted',
      'ledger.restored',
    ]) {
      expect(remoteCatalogueEffect(change([t, 'sale.completed'], ['p1']))).toBe('catalogue');
    }
  });

  it('an unknown change (a replay) counts as a catalogue edit', () => {
    expect(remoteCatalogueEffect(null)).toBe('catalogue');
  });

  it('a patient, a user or a shift is nothing to the till', () => {
    expect(
      remoteCatalogueEffect(change(['patient.upserted', 'shift.opened', 'user.updated'])),
    ).toBe('none');
  });
});
