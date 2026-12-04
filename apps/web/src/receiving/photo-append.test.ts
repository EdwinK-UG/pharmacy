import type { CellConfidence, DraftInvoice, DraftInvoiceLine } from '@dawa/ingest';
import { describe, expect, it } from 'vitest';
import { appendPhotoPageLines, dropLineConfidences, newPageConfidences } from './photo-append.js';

function line(i: number, patch: Partial<DraftInvoiceLine> = {}): DraftInvoiceLine {
  return {
    rowId: `r${String(i)}`,
    lineIndex: i,
    description: `ITEM ${String(i)}`,
    packText: "1's",
    packBaseQty: 1,
    batchNo: '',
    expiryDate: null,
    invoicedQty: 1,
    receivedQty: 1,
    freeQty: 0,
    unitCostUgx: 100,
    lineTotalUgx: 100,
    verified: false,
    ...patch,
  };
}
const draftOf = (lines: DraftInvoiceLine[]): DraftInvoice => ({
  sourceTier: 'T1_OCR',
  supplierName: 'S',
  invoiceNo: 'N',
  invoiceDate: null,
  subtotalUgx: lines.reduce((s, l) => s + l.lineTotalUgx, 0),
  discountUgx: 0,
  taxUgx: 0,
  totalUgx: 0,
  lines,
});

describe('appendPhotoPageLines', () => {
  it('keeps the clerk edits made while the next page was being read', () => {
    // The draft when the upload started had 2 lines; since then line 0 was corrected and ticked and
    // line 1 removed. The page result is applied to the CURRENT draft.
    const current = draftOf([line(0, { invoicedQty: 7, lineTotalUgx: 700, verified: true })]);
    const out = appendPhotoPageLines(current, [line(2), line(3)], null);
    expect(out.lines.map((l) => l.rowId)).toEqual(['r0', 'r2', 'r3']);
    expect(out.lines[0]).toMatchObject({ invoicedQty: 7, verified: true });
    expect(out.lines.map((l) => l.lineIndex)).toEqual([0, 1, 2]);
    expect(out.subtotalUgx).toBe(700 + 100 + 100);
    expect(out.totalUgx).toBe(900);
  });

  it('uses the total printed on the last page when there is one', () => {
    const out = appendPhotoPageLines(draftOf([line(0)]), [line(1)], 12345);
    expect(out.totalUgx).toBe(12345);
  });

  it('renumbers the new confidences after the lines now on screen', () => {
    const all: CellConfidence[] = [
      { lineIndex: 0, field: 'description', confidence: 0.9, rawText: 'a' },
      { lineIndex: 2, field: 'description', confidence: 0.4, rawText: 'b' },
      { lineIndex: 3, field: 'batchNo', confidence: 0.5, rawText: 'c' },
    ];
    const out = newPageConfidences(all, 2, 1); // page 2 added source lines 2..3; 1 line on screen
    expect(out.map((c) => c.lineIndex)).toEqual([1, 2]);
    expect(out[0]?.confidence).toBe(0.4);
  });
});

describe('dropLineConfidences edges', () => {
  const conf = (lineIndex: number): CellConfidence => ({
    lineIndex,
    field: 'batchNo',
    confidence: 0.5,
    rawText: `r${String(lineIndex)}`,
  });
  const all = [conf(0), conf(1), conf(2), conf(3)];
  const ids = (c: CellConfidence[]): string[] =>
    c.map((x) => `${String(x.lineIndex)}:${x.rawText}`);

  it('a delete at the start moves everything up', () => {
    expect(ids(dropLineConfidences(all, 0))).toEqual(['0:r1', '1:r2', '2:r3']);
  });
  it('a delete at the end changes nothing else', () => {
    expect(ids(dropLineConfidences(all, 3))).toEqual(['0:r0', '1:r1', '2:r2']);
  });
  it('two deletes in a row keep the marks on their own lines', () => {
    // delete line 1, then (the old line 3, now at index 2)
    expect(ids(dropLineConfidences(dropLineConfidences(all, 1), 2))).toEqual(['0:r0', '1:r2']);
  });
});

describe('dropLineConfidences', () => {
  it('drops the removed line and moves the amber marks of the lines below up', () => {
    const conf = (lineIndex: number, field: CellConfidence['field']): CellConfidence => ({
      lineIndex,
      field,
      confidence: 0.5,
      rawText: `r${String(lineIndex)}`,
    });
    const all = [
      conf(0, 'batchNo'),
      conf(1, 'description'),
      conf(2, 'batchNo'),
      conf(3, 'expiryDate'),
    ];
    expect(dropLineConfidences(all, 1).map((c) => [c.lineIndex, c.field, c.rawText])).toEqual([
      [0, 'batchNo', 'r0'],
      [1, 'batchNo', 'r2'],
      [2, 'expiryDate', 'r3'],
    ]);
  });
});
