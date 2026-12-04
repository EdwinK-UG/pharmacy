import { describe, expect, it } from 'vitest';
import { draftFromCloudInvoice } from './cloud-draft.js';

describe('draftFromCloudInvoice (ADR-022)', () => {
  const draft = draftFromCloudInvoice({
    header: { supplier: 'S1 Pharma', invoiceNo: 'INV-1', invoiceDate: '2026-11-30', total: 80000 },
    lines: [
      {
        description: 'AMOXICILLIN 500MG',
        packText: '10x10',
        qty: 5,
        freeQty: 1,
        batchNo: 'AMX2409',
        expiryDate: '2028-09',
        unitCost: 12000,
        lineTotal: 60000,
        arithmetic: 'ok',
        uncertain: [],
      },
      {
        description: 'PARACETAMOL',
        packText: '',
        qty: 3,
        freeQty: 0,
        batchNo: '',
        expiryDate: null,
        unitCost: 5000,
        lineTotal: 20000,
        arithmetic: 'mismatch',
        uncertain: ['qty', 'unitCost', 'lineTotal'],
      },
    ],
  });

  it('fills the same draft the offline reader makes', () => {
    expect(draft.sourceTier).toBe('T3_CLOUD');
    expect(draft.supplierName).toBe('S1 Pharma');
    expect(draft.totalUgx).toBe(80000);
    expect(draft.subtotalUgx).toBe(80000);
    expect(draft.lines[0]).toMatchObject({
      lineIndex: 0,
      packBaseQty: 100,
      expiryDate: '2028-09-30',
      invoicedQty: 5,
      receivedQty: 5,
      freeQty: 1,
      arithmetic: 'ok',
      verified: false,
    });
    expect(draft.lines[1]).toMatchObject({ packBaseQty: 1, packText: "1's", expiryDate: null });
  });

  it('shows what is unsure or missing as low confidence (amber), the rest as sure', () => {
    const conf = (i: number, f: string) =>
      draft.confidences.find((c) => c.lineIndex === i && c.field === f)?.confidence ?? -1;
    expect(conf(0, 'batchNo')).toBeGreaterThanOrEqual(0.85);
    expect(conf(1, 'invoicedQty')).toBeLessThan(0.85);
    expect(conf(1, 'unitCostUgx')).toBeLessThan(0.85);
    expect(conf(1, 'lineTotalUgx')).toBeLessThan(0.85);
    expect(conf(1, 'batchNo')).toBeLessThan(0.85); // missing
    expect(conf(1, 'expiryDate')).toBeLessThan(0.85);
    expect(conf(1, 'description')).toBeGreaterThanOrEqual(0.85);
  });

  it('uses the lines total when the invoice shows none', () => {
    const d = draftFromCloudInvoice({
      header: { supplier: '', invoiceNo: '', invoiceDate: null, total: null },
      lines: [],
    });
    expect(d.totalUgx).toBe(0);
    expect(d.lines).toEqual([]);
  });
});

describe('draftFromCloudInvoice row numbers', () => {
  const line = (description: string) => ({
    description,
    packText: '',
    qty: 1,
    freeQty: 0,
    batchNo: 'B1',
    expiryDate: null,
    unitCost: 1000,
    lineTotal: 1000,
    arithmetic: 'ok' as const,
    uncertain: [],
  });
  it('strips serials like the offline reader', () => {
    const d = draftFromCloudInvoice({
      header: { supplier: 'S1', invoiceNo: 'I1', invoiceDate: null, total: null },
      lines: [line('1 Zedomol Tabs'), line('2 Quillex Syrup'), line('4 Brantil 5 x 10')],
    });
    expect(d.lines.map((l) => l.description)).toEqual([
      'Zedomol Tabs',
      'Quillex Syrup',
      'Brantil 5 x 10',
    ]);
    const c = d.confidences.find((x) => x.field === 'description');
    expect(c?.rawText).toBe('1 Zedomol Tabs');
    expect(c?.confidence).toBeLessThan(0.85);
  });
});
