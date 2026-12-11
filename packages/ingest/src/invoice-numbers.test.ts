import { describe, expect, it } from 'vitest';
import { parseQty } from './layout.js';
import { normalizeUgx, normalizeUgxCell } from './normalizers.js';
import { extractInvoiceFromTableRows, inferColumnMapping } from './tabular.js';
import type { DraftInvoice, DraftInvoiceLine } from './types.js';
import { validateDraftGrn } from './validator.js';

/**
 * Review R5-M2, R5-S2, R5-S3: supplier invoice quantities and prices are read as the numbers they
 * are. "10.00" is ten, never 1,000; "2.5", "-2" or "1O" are never turned into another number
 * quietly: the line is amber and cannot be posted until the clerk types the quantity. Prices with
 * dot thousands ("18.500") or the "/-" suffix are read in full. Synthetic data only.
 */

const HEADERS = ['Description', 'Qty', 'Free', 'Rate', 'Amount'];

function read(rows: string[][]) {
  return extractInvoiceFromTableRows([HEADERS, ...rows], inferColumnMapping(HEADERS));
}

describe('supplier CSV / Excel invoice quantities (R5-M2)', () => {
  it('reads "10.00" as ten and a unit word as its number', () => {
    const d = read([
      ['Zentamol 500mg', '10.00', '', '18,500', ''],
      ['Bexacil 250mg', '12 tabs', '1.00', '1,000', ''],
      ['Aurexol', '1,200', '', '50', ''],
    ]);
    expect(d.lines.map((l) => [l.invoicedQty, l.freeQty, l.lineTotalUgx])).toEqual([
      [10, 0, 185_000],
      [12, 1, 12_000],
      [1200, 0, 60_000],
    ]);
    expect(d.lines.every((l) => !l.qtyIssue)).toBe(true);
  });

  it('never turns "2.5", "-2" or "1O" into another number: the line waits for the clerk', () => {
    const d = read([
      ['Zentamol 500mg', '2.5', '', '1000', ''],
      ['Bexacil 250mg', '-2', '', '1000', ''],
      ['Aurexol', '1O', '', '1000', ''],
    ]);
    expect(d.lines.map((l) => l.invoicedQty)).toEqual([0, 0, 0]);
    expect(d.lines.map((l) => l.qtyIssue?.reason)).toEqual(['not_whole', 'negative', 'unreadable']);
    expect(d.lines.map((l) => l.qtyIssue?.raw)).toEqual(['2.5', '-2', '1O']);
    // amber on screen (the receiving screen marks anything under 0.85)
    for (const c of d.confidences.filter((x) => x.field === 'invoicedQty')) {
      expect(c.confidence).toBeLessThan(0.85);
    }
  });
});

describe('supplier invoice prices (R5-M2, R5-S2)', () => {
  it('reads dot thousands and the "/-" suffix in the CSV path', () => {
    const d = read([
      ['Zentamol 500mg', '2', '', '18.500', ''],
      ['Bexacil 250mg', '1', '', '18,500/-', '18,500/-'],
      ['Aurexol', '3', '', '5,000/=', '15,000/='],
    ]);
    expect(d.lines.map((l) => [l.unitCostUgx, l.lineTotalUgx])).toEqual([
      [18_500, 37_000],
      [18_500, 18_500],
      [5_000, 15_000],
    ]);
  });

  it('normalizeUgx and normalizeUgxCell accept "/-" as well as "/="', () => {
    expect(normalizeUgx('18,500/-')).toBe(18_500);
    expect(normalizeUgx('5,000/-')).toBe(5_000);
    expect(normalizeUgx('5,000/=-')).toBe(5_000);
    expect(normalizeUgxCell('18,500/-')).toBe(18_500);
    expect(normalizeUgxCell('5,000/-')).toBe(5_000);
    expect(normalizeUgxCell('5,000/=')).toBe(5_000);
  });
});

describe('photo invoice quantity with a thousands separator (R5-S3)', () => {
  it('reads "1,200" and "1,200 Tabs" as 1,200 and keeps "N + M" as free goods', () => {
    expect(parseQty('1,200')).toEqual({ qty: 1200, free: 0 });
    expect(parseQty('1,200 Tabs')).toEqual({ qty: 1200, free: 0 });
    expect(parseQty('12,000 pcs')).toEqual({ qty: 12000, free: 0 });
    expect(parseQty('10+2')).toEqual({ qty: 10, free: 2 });
    expect(parseQty('5 Pkt')).toEqual({ qty: 5, free: 0 });
  });
});

function line(over: Partial<DraftInvoiceLine>): DraftInvoiceLine {
  return {
    lineIndex: 0,
    description: 'Zentamol 500mg',
    packText: '10x10',
    packBaseQty: 100,
    batchNo: 'B1',
    expiryDate: '2028-06-30',
    invoicedQty: 10,
    receivedQty: 10,
    freeQty: 0,
    unitCostUgx: 1000,
    lineTotalUgx: 10_000,
    matchedProductId: 'prod-1',
    matchedUnitLevel: 'box',
    verified: true,
    ...over,
  };
}

function validate(lines: DraftInvoiceLine[]) {
  const total = lines.reduce((a, l) => a + l.lineTotalUgx, 0);
  const draft: DraftInvoice = {
    sourceTier: 'T0_CSV',
    supplierName: 'Synthetic Supplier',
    invoiceNo: 'INV-1',
    invoiceDate: '2026-11-27',
    subtotalUgx: total,
    discountUgx: 0,
    taxUgx: 0,
    totalUgx: total,
    lines,
  };
  return validateDraftGrn({
    draft,
    supplierId: 'sup-1',
    asOfDateIso: '2026-11-27',
    existingSupplierInvoiceNos: [],
    lastCostPerBaseUnitByProductId: new Map(),
  });
}

describe('posting is held for a quantity that was not read, or a line that does not add up', () => {
  it('a quantity that could not be read is an error until the clerk changes it', () => {
    const issue = { raw: '2.5', reason: 'not_whole' as const, parsedAs: 0 };
    const held = validate([
      line({ invoicedQty: 0, receivedQty: 0, lineTotalUgx: 0, qtyIssue: issue }),
    ]);
    expect(held.canPost).toBe(false);
    expect(held.errors.map((e) => e.code)).toContain('QTY_NOT_READ');
    expect(held.errors.find((e) => e.code === 'QTY_NOT_READ')?.message).toContain('"2.5"');
    // the clerk typed 3: the reading problem is gone
    const fixed = validate([
      line({ invoicedQty: 3, receivedQty: 3, lineTotalUgx: 3000, qtyIssue: issue }),
    ]);
    expect(fixed.errors.map((e) => e.code)).not.toContain('QTY_NOT_READ');
  });

  it('a line total more than 1 % off qty x rate is an error; a rounding difference is a warning', () => {
    const off = validate([line({ invoicedQty: 1000, receivedQty: 1000, lineTotalUgx: 10_000 })]);
    expect(off.errors.map((e) => e.code)).toContain('ARITHMETIC_LINE_MISMATCH');
    const rounding = validate([line({ invoicedQty: 10, unitCostUgx: 1001, lineTotalUgx: 10_000 })]);
    expect(rounding.errors.map((e) => e.code)).not.toContain('ARITHMETIC_LINE_MISMATCH');
    expect(rounding.warnings.map((w) => w.code)).toContain('ARITHMETIC_LINE_MISMATCH');
  });
});

describe('PR #170 review: prices with 3+ decimals, unreadable free goods and prices', () => {
  it('reads a plain decimal price as a decimal, rounded to whole UGX (never 1,000x, never 0)', () => {
    const d = read([
      ['Zentamol 500mg', '12', '', '2083.3333333333335', ''],
      ['Bexacil 250mg', '10', '', '1234.567', ''],
      ['Aurexol', '1', '', '1250.000', ''],
      ['Kovarin', '1', '', '12,345.678', ''],
      ['Nuvacort', '2', '', '18.500', ''],
      ['Soladerm', '1', '', '12.345,678', ''],
      ['Veltrox', '3', '', '1,250', '3,750.000'],
    ]);
    expect(d.lines.map((l) => l.unitCostUgx)).toEqual([
      2083, 1235, 1250, 12346, 18500, 12346, 1250,
    ]);
    expect(d.lines.map((l) => l.lineTotalUgx)).toEqual([
      24_996, 12_350, 1250, 12_346, 37_000, 12_346, 3750,
    ]);
    expect(d.lines.every((l) => !l.costIssue && !l.amountIssue)).toBe(true);
  });

  it('a price that cannot be read holds the line until the clerk types it', () => {
    const d = read([['Zentamol 500mg', '2', '', 'twelve', '']]);
    const l0 = d.lines[0];
    expect(l0?.unitCostUgx).toBe(0);
    expect(l0?.costIssue).toEqual({ raw: 'twelve', parsedAs: 0 });
    expect(d.confidences.find((c) => c.field === 'unitCostUgx')?.confidence).toBeLessThan(0.85);
    if (!l0) throw new Error('no line');
    const held = validate([
      {
        ...l0,
        verified: true,
        matchedProductId: 'prod-1',
        batchNo: 'B1',
        expiryDate: '2028-06-30',
      },
    ]);
    expect(held.canPost).toBe(false);
    expect(held.errors.map((e) => e.code)).toContain('PRICE_NOT_READ');
    expect(held.errors.find((e) => e.code === 'PRICE_NOT_READ')?.message).toContain('"twelve"');
    const fixed = validate([
      {
        ...l0,
        unitCostUgx: 1000,
        lineTotalUgx: 2000,
        verified: true,
        matchedProductId: 'prod-1',
        batchNo: 'B1',
        expiryDate: '2028-06-30',
      },
    ]);
    expect(fixed.errors.map((e) => e.code)).not.toContain('PRICE_NOT_READ');
  });

  it('an amount that cannot be read is held until the clerk has checked and ticked the line', () => {
    const d = read([['Zentamol 500mg', '2', '', '1000', 'two thousand']]);
    const l0 = d.lines[0];
    if (!l0) throw new Error('no line');
    expect(l0.lineTotalUgx).toBe(2000);
    expect(l0.amountIssue).toEqual({ raw: 'two thousand', parsedAs: 2000 });
    const base = { matchedProductId: 'prod-1', batchNo: 'B1', expiryDate: '2028-06-30' };
    const held = validate([{ ...l0, ...base, verified: false }]);
    expect(held.errors.map((e) => e.code)).toContain('PRICE_NOT_READ');
    const ticked = validate([{ ...l0, ...base, verified: true }]);
    expect(ticked.errors.map((e) => e.code)).not.toContain('PRICE_NOT_READ');
  });

  it('a free quantity that cannot be read ("1O", "2.5") holds the line until the clerk types it', () => {
    const d = read([
      ['Zentamol 500mg', '12', '1O', '1000', ''],
      ['Bexacil 250mg', '12', '2.5', '1000', ''],
    ]);
    expect(d.lines.map((l) => l.freeQty)).toEqual([0, 0]);
    expect(d.lines.map((l) => l.freeQtyIssue?.reason)).toEqual(['unreadable', 'not_whole']);
    expect(d.lines.every((l) => !l.qtyIssue)).toBe(true);
    const l0 = d.lines[0];
    if (!l0) throw new Error('no line');
    const base = {
      matchedProductId: 'prod-1',
      batchNo: 'B1',
      expiryDate: '2028-06-30',
      verified: true,
    };
    const held = validate([{ ...l0, ...base }]);
    expect(held.canPost).toBe(false);
    const err = held.errors.find((e) => e.code === 'QTY_NOT_READ');
    expect(err?.message).toContain('"1O"');
    expect(err?.message).toContain('free');
    const fixed = validate([{ ...l0, ...base, freeQty: 1 }]);
    expect(fixed.errors.map((e) => e.code)).not.toContain('QTY_NOT_READ');
  });

  it('the line check allows for a rate rounded to whole UGX', () => {
    // 1000 @ "33.45" with Amount 33,450: the rate reads as 33 (33,000), off only by rounding.
    const a = validate([
      line({ invoicedQty: 1000, receivedQty: 1000, unitCostUgx: 33, lineTotalUgx: 33_450 }),
    ]);
    expect(a.errors.map((e) => e.code)).not.toContain('ARITHMETIC_LINE_MISMATCH');
    // 7 @ "14.30" with Amount 100: 98 vs 100.
    const b = validate([
      line({ invoicedQty: 7, receivedQty: 7, unitCostUgx: 14, lineTotalUgx: 100 }),
    ]);
    expect(b.errors.map((e) => e.code)).not.toContain('ARITHMETIC_LINE_MISMATCH');
    // R5-M2 still caught: 1000 read instead of 10 at UGX 500.
    const c = validate([
      line({ invoicedQty: 1000, receivedQty: 1000, unitCostUgx: 500, lineTotalUgx: 5000 }),
    ]);
    expect(c.errors.map((e) => e.code)).toContain('ARITHMETIC_LINE_MISMATCH');
  });
});

describe('PR #170 review round 2: dashes, currency text, odd commas', () => {
  const base = {
    matchedProductId: 'prod-1',
    batchNo: 'B1',
    expiryDate: '2028-06-30',
    verified: true,
  };

  it('a lone dash in Free, Price or Qty means none (Excel Accounting zero), never a hold', () => {
    const d = read([
      ['Zentamol 500mg', '12', '-', '1000', '12,000'],
      ['Bexacil 250mg', '12', ' - ', '1000', '12,000'],
      ['Aurexol', '10', '–', '1,000', ''],
      ['Kovarin sample', '-', '2', '-', '-'],
      ['Nuvacort', '5', '—', '1000', ''],
    ]);
    expect(d.lines.map((l) => [l.invoicedQty, l.freeQty, l.unitCostUgx, l.lineTotalUgx])).toEqual([
      [12, 0, 1000, 12_000],
      [12, 0, 1000, 12_000],
      [10, 0, 1000, 10_000],
      [0, 2, 0, 0],
      [5, 0, 1000, 5000],
    ]);
    expect(
      d.lines.every((l) => !l.qtyIssue && !l.freeQtyIssue && !l.costIssue && !l.amountIssue),
    ).toBe(true);
    const v = validate(d.lines.map((l) => ({ ...l, ...base, receivedQty: l.invoicedQty })));
    expect(v.errors.map((e) => e.code)).not.toContain('QTY_NOT_READ');
    expect(v.errors.map((e) => e.code)).not.toContain('PRICE_NOT_READ');
    // "1O" and "2.5" are still held.
    const held = read([
      ['Zentamol 500mg', '12', '1O', '1000', ''],
      ['Bexacil', '2.5', '', '1000', ''],
    ]);
    expect(held.lines.map((l) => [l.freeQtyIssue?.reason, l.qtyIssue?.reason])).toEqual([
      ['unreadable', undefined],
      [undefined, 'not_whole'],
    ]);
  });

  it('reads currency text before or after the number, with or without a dot', () => {
    const d = read([
      ['A', '1', '', 'USh. 1000', ''],
      ['B', '1', '', 'UGX. 750', ''],
      ['C', '1', '', '1000 UGX', ''],
      ['D', '1', '', '1,000 USh', ''],
      ['E', '1', '', 'UShs 2,500', ''],
      ['F', '1', '', 'Shs. 5,000/-', ''],
      ['G', '1', '', '500/= UGX', ''],
      ['H', '1', '', '1,250.50 Ushs.', ''],
    ]);
    expect(d.lines.map((l) => l.unitCostUgx)).toEqual([
      1000, 750, 1000, 1000, 2500, 5000, 500, 1251,
    ]);
    expect(d.lines.every((l) => !l.costIssue)).toBe(true);
  });

  it('a single comma followed by 3+ digits that are not thousands is held, never 1 UGX', () => {
    const d = read([['Zentamol 500mg', '2', '', '1,2500', '']]);
    expect(d.lines[0]?.unitCostUgx).toBe(0);
    expect(d.lines[0]?.costIssue).toEqual({ raw: '1,2500', parsedAs: 0 });
    // thousands and short decimals are unchanged
    const ok = read([
      ['A', '1', '', '1,250', ''],
      ['B', '1', '', '18,5', ''],
      ['C', '1', '', '12,345', ''],
    ]);
    expect(ok.lines.map((l) => l.unitCostUgx)).toEqual([1250, 19, 12_345]);
  });
});
