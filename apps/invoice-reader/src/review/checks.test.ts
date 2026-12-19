import { draftFromCloudInvoice } from '@dawa/ingest';
import { describe, expect, it } from 'vitest';
import type { ReaderInvoice } from '../model/types.js';
import {
  canExportInvoice,
  computeActiveAmberFields,
  formatKampalaDate,
  hasLineArithmeticMismatch,
  invoiceTotalComparisonNote,
  readerInvoiceFromDraft,
} from './checks.js';

function makeInvoice(): ReaderInvoice {
  return {
    id: 'inv-check',
    supplierName: 'Sample Supplier Ltd',
    invoiceNo: 'SMP-10',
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

  it('flags pack cell amber when pack text is strip-only/invalid or pack size is required for export', () => {
    const inv = makeInvoice();
    const line = inv.lines[0];
    if (!line) throw new Error('missing line');

    line.packText = '10 strips';
    line.packBaseQty = null;
    expect(computeActiveAmberFields(line)).toContain('pack');

    line.packText = 'Box of 10 strips';
    line.packBaseQty = null;
    expect(computeActiveAmberFields(line)).toContain('pack');

    line.packText = '60 ml';
    line.packBaseQty = 1;
    expect(computeActiveAmberFields(line, { requirePackSize: true })).not.toContain('pack');

    line.packText = null;
    line.packBaseQty = null;
    line.matchedPackBaseQty = null;
    expect(computeActiveAmberFields(line, { requirePackSize: false })).not.toContain('pack');
    expect(computeActiveAmberFields(line, { requirePackSize: true })).toContain('pack');
    expect(canExportInvoice(inv, { requirePackSize: true }).allowed).toBe(false);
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

  it('formats duplicate-export timestamps in Africa/Kampala (UTC+3), not UTC', () => {
    // 22:30 UTC on June 15 is 01:30 EAT on June 16 in Africa/Kampala
    expect(formatKampalaDate('2026-06-15T22:30:00.000Z')).toBe('2026-06-16');
    expect(formatKampalaDate('2026-06-15T20:59:59.000Z')).toBe('2026-06-15');
  });

  it('keeps strip-only packs unknown (null) and reads volume-only liquids as 1 bottle from drafts', () => {
    const inv = readerInvoiceFromDraft(
      {
        sourceTier: 'T3_CLOUD',
        supplierName: 'Sample Supplier Ltd',
        invoiceNo: 'SMP-22',
        invoiceDate: '2026-06-15',
        subtotalUgx: 30000,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: 30000,
        lines: [
          {
            lineIndex: 0,
            description: 'Amoxicillin 500mg Caps',
            packText: 'Box of 10 strips',
            packBaseQty: 10,
            batchNo: 'B1',
            expiryDate: '2028-06-30',
            invoicedQty: 1,
            receivedQty: 1,
            freeQty: 0,
            unitCostUgx: 20000,
            lineTotalUgx: 20000,
            verified: false,
          },
          {
            lineIndex: 1,
            description: 'Cough Syrup 60ml',
            packText: '60 ml',
            packBaseQty: 1,
            batchNo: 'B2',
            expiryDate: '2028-06-30',
            invoicedQty: 2,
            receivedQty: 2,
            freeQty: 0,
            unitCostUgx: 5000,
            lineTotalUgx: 10000,
            verified: false,
          },
        ],
      },
      [],
      'cloud',
      [],
      [],
    );

    expect(inv.lines[0]?.packBaseQty).toBeNull();
    expect(inv.lines[1]?.packBaseQty).toBe(1);
    expect(computeActiveAmberFields(inv.lines[0] as NonNullable<(typeof inv.lines)[0]>)).toContain(
      'pack',
    );
    expect(
      computeActiveAmberFields(inv.lines[1] as NonNullable<(typeof inv.lines)[1]>, {
        requirePackSize: true,
      }),
    ).not.toContain('pack');
  });

  describe('pack size when the invoice has no pack column', () => {
    function readLines(lines: Array<{ description: string; packText: string }>) {
      const draft = draftFromCloudInvoice({
        header: {
          supplier: 'Sample Supplier Ltd',
          invoiceNo: 'SMP-30',
          invoiceDate: '2026-06-20',
          total: null,
        },
        lines: lines.map((l) => ({
          ...l,
          batchNo: 'B1',
          expiryDate: '2028-06',
          qty: 1,
          freeQty: 0,
          unitCost: 13000,
          lineTotal: 13000,
          arithmetic: 'ok' as const,
          uncertain: [],
        })),
      });
      return readerInvoiceFromDraft(draft, draft.confidences, 'cloud', [], []);
    }

    it('reads the pack size from the name instead of treating the line as a pack of 1', () => {
      const inv = readLines([
        { description: 'Zentol Tab 100s', packText: '' },
        { description: "Ferrovit Tabs 10x10's (Brand)", packText: 'Pkt' },
        { description: 'Tussix Syrup 100ml', packText: '' },
      ]);
      expect(inv.lines.map((l) => [l.packText, l.packBaseQty, l.packFromName])).toEqual([
        ['100s', 100, true],
        ["10x10's", 100, true],
        ['100ml', 1, true],
      ]);
      for (const line of inv.lines) {
        expect(computeActiveAmberFields(line, { requirePackSize: true })).toContain('pack');
        line.checkedFields = ['pack'];
        expect(computeActiveAmberFields(line, { requirePackSize: true })).not.toContain('pack');
      }
    });

    it('keeps the pack unknown and blocks a base-unit export when the name is not clear', () => {
      const inv = readLines([
        { description: 'Gastrokit Tab 7x1x6', packText: '' },
        { description: 'Nasalin Drops', packText: 'Pcs' },
        { description: 'Bandex Wrap 7X5Mtr', packText: '' },
      ]);
      for (const line of inv.lines) {
        expect(line.packBaseQty).toBeNull();
        expect(line.packText).toBeNull();
        expect(line.packFromName).toBeUndefined();
        line.checkedFields = ['pack'];
        expect(computeActiveAmberFields(line, { requirePackSize: true })).toContain('pack');
        line.confirmed = true;
      }
      expect(canExportInvoice(inv, { requirePackSize: true }).allowed).toBe(false);
    });

    it('uses a pack cell with a number in it over the name', () => {
      const inv = readLines([
        { description: 'Zentol Tab 100s', packText: '1x30' },
        { description: 'Zentol Tab 100s', packText: '10 strips' },
      ]);
      expect(inv.lines[0]).toMatchObject({ packText: '1x30', packBaseQty: 30 });
      expect(inv.lines[0]?.packFromName).toBeUndefined();
      expect(inv.lines[1]).toMatchObject({ packText: '10 strips', packBaseQty: null });
      expect(
        computeActiveAmberFields(inv.lines[1] as NonNullable<(typeof inv.lines)[1]>),
      ).toContain('pack');
    });
  });
});
