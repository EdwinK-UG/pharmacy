import type { DraftInvoiceLine } from '@dawa/ingest';
import { describe, expect, it } from 'vitest';
import {
  applyDeliveryLabel,
  applyLineEdit,
  emptyLabelAmounts,
  labelUnitProblem,
} from './line-edit.js';

const line: DraftInvoiceLine = {
  lineIndex: 0,
  description: 'Synthetic Tab',
  packText: '10x10',
  packBaseQty: 100,
  batchNo: 'B1',
  expiryDate: '2028-06-30',
  invoicedQty: 0,
  receivedQty: 0,
  freeQty: 0,
  unitCostUgx: 0,
  lineTotalUgx: 0,
  qtyIssue: { raw: '1O', reason: 'unreadable', parsedAs: 0 },
  freeQtyIssue: { raw: '2.5', reason: 'not_whole', parsedAs: 0 },
  costIssue: { raw: 'twelve', parsedAs: 0 },
  verified: false,
};

describe('a value the clerk types clears that cell\'s "could not be read" hold (PR #170 review)', () => {
  it('even when the typed value is 0, the same as what was read', () => {
    const free = applyLineEdit(line, { freeQty: 0 });
    expect(free.freeQtyIssue).toBeNull();
    expect(free.qtyIssue).toEqual(line.qtyIssue);
    const qty = applyLineEdit(line, { invoicedQty: 0, receivedQty: 0 });
    expect(qty.qtyIssue).toBeNull();
    const cost = applyLineEdit(line, { unitCostUgx: 0 });
    expect(cost.costIssue).toBeNull();
  });

  it('keeps the line total in step with qty x price', () => {
    const l = applyLineEdit(applyLineEdit(line, { invoicedQty: 12, receivedQty: 12 }), {
      unitCostUgx: 1000,
    });
    expect(l.lineTotalUgx).toBe(12_000);
    // other edits leave the holds alone
    const b = applyLineEdit(line, { batchNo: 'B2' });
    expect(b.qtyIssue).toEqual(line.qtyIssue);
    expect(b.costIssue).toEqual(line.costIssue);
  });
});

describe('offline delivery label', () => {
  const selected = {
    ...line,
    rowId: 'original',
    verified: true,
    noBatchOnInvoice: true,
    noExpiry: true,
  };
  const pair = { batch: 'A-007', iso: '2028-10-05' };
  it('pins the delivery row through reordering and keeps invoice checks intact', () => {
    const [first, second] = applyDeliveryLabel([line, selected], selected, pair, 'new');
    expect(first).toBe(line);
    expect(second).toEqual({
      ...selected,
      batchNo: pair.batch,
      expiryDate: pair.iso,
      verified: false,
      noExpiry: false,
      noBatchOnInvoice: false,
    });
  });
  it('drops a reading when that row has since been replaced, even with the same row ID', () => {
    const newer = { ...selected, batchNo: 'A-009' };
    expect(applyDeliveryLabel([newer], selected, pair, 'new')[0]).toBe(newer);
    expect(applyDeliveryLabel([], selected, pair, 'new')).toEqual([]);
  });
});

describe('receiving from a carton', () => {
  const product = {
    id: 'a',
    brandName: 'Test',
    barcodes: [],
    units: [{ level: 'box', name: 'Box', baseQty: 100 }],
  };
  const carton = {
    ...line,
    ...emptyLabelAmounts(),
    matchedProductId: product.id,
    labelProductId: product.id,
    matchedUnitLevel: 'box',
  };
  it('requires an explicit quantity and price, including an intentional zero price', () => {
    const edited = applyLineEdit(carton, { invoicedQty: 3, receivedQty: 3 });
    expect(edited.qtyIssue).toBeNull();
    expect(edited.costIssue).toBeTruthy();
    expect(applyLineEdit(edited, { unitCostUgx: 0 }).costIssue).toBeNull();
    expect(applyLineEdit({ ...edited, verified: true }, { batchNo: 'B2' }).verified).toBe(false);
  });
  it('cannot post a missing unit, different product or changed pack definition', () => {
    expect(labelUnitProblem([carton], [product])).toBeNull();
    for (const entry of [
      { ...carton, matchedUnitLevel: 'strip' },
      { ...carton, matchedProductId: 'other' },
      { ...carton, packBaseQty: 10 },
    ]) {
      expect(labelUnitProblem([entry], [product])).toMatch(/Line 1/);
    }
    expect(labelUnitProblem([carton], [])).toMatch(/Line 1/);
  });
});
