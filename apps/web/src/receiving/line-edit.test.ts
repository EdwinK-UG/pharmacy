import type { DraftInvoiceLine } from '@dawa/ingest';
import { describe, expect, it } from 'vitest';
import { applyLineEdit } from './line-edit.js';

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
