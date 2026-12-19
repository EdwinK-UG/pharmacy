import { describe, expect, it } from 'vitest';
import { remoteCatalogueEffect } from './remote-change.js';

const change = (opTypes: string[], productIds: string[] = [], batchIds: string[] = []) => ({
  opTypes,
  productIds,
  batchIds,
});

describe('remoteCatalogueEffect (R3-M4)', () => {
  it('a sale, a void, a count or a batch status from another device only moves stock', () => {
    expect(remoteCatalogueEffect(change(['sale.completed'], ['p1'], ['b1']))).toBe('stock');
    expect(remoteCatalogueEffect(change(['sale.voided', 'sale.refunded'], ['p1'], ['b1']))).toBe(
      'stock',
    );
    expect(remoteCatalogueEffect(change(['batch.received'], ['p1'], ['b2']))).toBe('stock');
    expect(remoteCatalogueEffect(change(['batch.status_changed'], [], ['b1']))).toBe('stock');
    expect(remoteCatalogueEffect(change(['opening_stock.counted'], ['p1'], ['b1']))).toBe('stock');
    expect(remoteCatalogueEffect(change(['wholesale.invoice_issued'], ['p1'], ['b1']))).toBe(
      'stock',
    );
    // what usually travels with a sale changes nothing on the shelf
    expect(
      remoteCatalogueEffect(
        change(['sale.completed', 'shift.opened', 'outbox.queued', 'alert.raised'], ['p1']),
      ),
    ).toBe('stock');
  });

  it('a goods receipt is a catalogue edit: a line can set a new sell price (review of #185)', () => {
    expect(remoteCatalogueEffect(change(['grn.posted', 'batch.received'], ['p1'], ['b2']))).toBe(
      'catalogue',
    );
  });

  it('a stock op that names no product or batch is a full load, not skipped (review of #185)', () => {
    // opening_stock.voided names only its count entry and movement
    expect(remoteCatalogueEffect(change(['opening_stock.voided']))).toBe('catalogue');
    // ...even when another op on the same page names other products
    expect(remoteCatalogueEffect(change(['sale.completed', 'opening_stock.voided'], ['p1']))).toBe(
      'catalogue',
    );
    expect(remoteCatalogueEffect(change(['sale.completed']))).toBe('catalogue');
    expect(remoteCatalogueEffect(change(['wholesale.return_posted'], [], []))).toBe('catalogue');
  });

  it('an op type this list does not know is a catalogue edit', () => {
    expect(remoteCatalogueEffect(change(['something.new'], ['p1']))).toBe('catalogue');
    expect(remoteCatalogueEffect(change(['location.upserted']))).toBe('catalogue');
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

  it('a patient, a user, a shift, a customer or a setting is nothing to the till', () => {
    expect(
      remoteCatalogueEffect(change(['patient.upserted', 'shift.opened', 'user.updated'])),
    ).toBe('none');
    expect(
      remoteCatalogueEffect(
        change([
          'customer.upserted',
          'setting.changed',
          'price_list_item.set',
          'wholesale.payment_received',
          'prescription.dispensed',
          // the guided sale's coaching notes: read only by its report, no projection (#188)
          'guided_sale.recorded',
          // voice sale audit record: no projection (ADR-038)
          'voice_sale.recorded',
          // a reprint record: audit only (ADR-034)
          'receipt.reprinted',
        ]),
      ),
    ).toBe('none');
    expect(
      remoteCatalogueEffect(
        change(['sale.completed', 'guided_sale.recorded', 'voice_sale.recorded'], ['p1']),
      ),
    ).toBe('stock');
  });
});
