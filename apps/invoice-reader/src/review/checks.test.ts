import { describe, expect, it } from 'vitest';
import type { ReaderInvoice } from '../model/types.js';
import {
  canExportInvoice,
  computeActiveAmberFields,
  hasLineArithmeticMismatch,
  invoiceTotalComparisonNote,
} from './checks.js';

function makeInvoice(): ReaderInvoice {
  return {
    id: 'inv-check',
    supplierName: 'Kampala Wholesale',
    invoiceNo: 'KW-10',
    invoiceDate: '2026-06-01',
    invoiceTotalUgx: 50000,
    notes: [],
    sourceTier: 'T3_CLOUD',
    readWith: 'cloud',
    lines: [
      {
        id: 'l1',
        lineNo: 1,
        description: 'Paracetamol 500mg',
        packText: '10x10',
        packBaseQty: 100,
        batchNo: 'B1',
        expiryDate: '2028-06',
        qty: 2,
        unitCostUgx: 25000,
        lineTotalUgx: 50000,
        freeQty: null,
        discountUgx: null,
        taxUgx: null,
        productCode: 'P-1',
        matchedProductName: 'Paracetamol 500mg',
        matchedPackBaseQty: 100,
        isNonMedicine: false,
        uncertainFields: [],
        checkedFields: [],
        confirmed: true,
      },
    ],
  };
}

describe('review checks', () => {
  it('flags invoicedQty, unitCostUgx, and lineTotalUgx amber when qty * unitCost != lineTotal', () => {
    const inv = makeInvoice();
    const line = inv.lines[0];
    if (!line) throw new Error('missing line');
    line.lineTotalUgx = 45000;

    expect(hasLineArithmeticMismatch(line)).toBe(true);
    const amber = computeActiveAmberFields(line);
    expect(amber).toContain('invoicedQty');
    expect(amber).toContain('unitCostUgx');
    expect(amber).toContain('lineTotalUgx');
    expect(canExportInvoice(inv).allowed).toBe(false);
  });

  it('requires batch and expiry for medicines unless marked non-medicine', () => {
    const inv = makeInvoice();
    const line = inv.lines[0];
    if (!line) throw new Error('missing line');
    line.batchNo = null;
    line.expiryDate = null;

    expect(computeActiveAmberFields(line)).toEqual(
      expect.arrayContaining(['batchNo', 'expiryDate']),
    );
    line.isNonMedicine = true;
    expect(computeActiveAmberFields(line)).toEqual([]);
  });

  it('blocks export while any line is unticked or has an unchecked amber cell', () => {
    const inv = makeInvoice();
    const line = inv.lines[0];
    if (!line) throw new Error('missing line');
    line.uncertainFields = ['batchNo'];
    expect(canExportInvoice(inv).allowed).toBe(false);

    line.checkedFields = ['batchNo'];
    line.confirmed = false;
    expect(canExportInvoice(inv).allowed).toBe(false);

    line.confirmed = true;
    expect(canExportInvoice(inv).allowed).toBe(true);
  });

  it('notes when sum of line totals differs from printed invoice total', () => {
    const inv = makeInvoice();
    expect(invoiceTotalComparisonNote(inv)).toBeNull();
    inv.invoiceTotalUgx = 55000;
    expect(invoiceTotalComparisonNote(inv)).toContain('5,000 less');
  });
});
