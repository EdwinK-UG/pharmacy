import { describe, expect, it } from 'vitest';
import type { DraftInvoice, DraftInvoiceLine } from './types.js';
import { validateDraftGrn } from './validator.js';

const line = (over: Partial<DraftInvoiceLine>): DraftInvoiceLine => ({
  lineIndex: 0,
  description: 'Amoxyl 500mg',
  packText: '10x10',
  packBaseQty: 100,
  batchNo: '',
  expiryDate: '2028-06-30',
  invoicedQty: 1,
  receivedQty: 1,
  freeQty: 0,
  unitCostUgx: 5000,
  lineTotalUgx: 5000,
  matchedProductId: 'p1',
  matchedUnitLevel: 'box',
  verified: true,
  ...over,
});

const check = (l: DraftInvoiceLine, autoBatchAllowed?: boolean) => {
  const draft: DraftInvoice = {
    sourceTier: 'MANUAL',
    supplierName: 'Kampala Pharma',
    invoiceNo: 'INV-1',
    invoiceDate: '2026-12-01',
    subtotalUgx: 5000,
    discountUgx: 0,
    taxUgx: 0,
    totalUgx: 5000,
    lines: [l],
  };
  return validateDraftGrn({
    draft,
    supplierId: 'sup-1',
    asOfDateIso: '2026-12-02',
    existingSupplierInvoiceNos: [],
    lastCostPerBaseUnitByProductId: new Map(),
    ...(autoBatchAllowed === undefined ? {} : { autoBatchAllowed }),
  });
};

describe('receiving a line with no batch on the invoice', () => {
  it('a missing batch blocks, and the message says how to fix it', () => {
    const r = check(line({}));
    expect(r.canPost).toBe(false);
    expect(r.errors).toHaveLength(1);
    const msg = r.errors[0]?.message ?? '';
    expect(msg).toContain('batch number is required');
    expect(msg).toContain('Type it from the invoice or the pack');
    expect(msg).toContain('scan the pack');
    expect(msg).toContain('No batch on invoice');
  });

  it('marked "No batch on invoice" with no batch yet: allowed (with a flagged warning) when the owner allows automatic ids', () => {
    const r = check(line({ noBatchOnInvoice: true }), true);
    expect(r.canPost).toBe(true);
    expect(r.errors).toEqual([]);
    const w = r.warnings.find((x) => x.code === 'AUTO_BATCH');
    expect(w?.message).toContain('automatic batch id');
    expect(w?.message).toContain('recall cannot find');
    expect(w?.message).toContain('expiry is still required');
  });

  it('marked, with automatic ids switched off: blocked, and the message names the way out', () => {
    for (const allowed of [false, undefined]) {
      const r = check(line({ noBatchOnInvoice: true }), allowed);
      expect(r.canPost).toBe(false);
      const msg = r.errors[0]?.message ?? '';
      expect(msg).toContain('marked "No batch on invoice"');
      expect(msg).toContain('Scan the pack or type the batch');
      expect(msg).toContain('automatic batch ids (Settings, Receiving)');
    }
  });

  it('a batch taken from the pack makes the line an ordinary one', () => {
    const r = check(line({ noBatchOnInvoice: true, batchNo: 'PK778' }), true);
    expect(r.canPost).toBe(true);
    expect(r.warnings.some((x) => x.code === 'AUTO_BATCH')).toBe(false);
  });

  it('the expiry stays required for an automatic batch, and an expired one is still blocked', () => {
    const none = check(line({ noBatchOnInvoice: true, expiryDate: null }), true);
    expect(none.canPost).toBe(false);
    expect(none.errors.map((e) => e.code)).toContain('MISSING_EXPIRY');
    const old = check(line({ noBatchOnInvoice: true, expiryDate: '2026-01-31' }), true);
    expect(old.canPost).toBe(false);
    expect(old.errors.map((e) => e.code)).toContain('EXPIRED_STOCK');
  });
});
