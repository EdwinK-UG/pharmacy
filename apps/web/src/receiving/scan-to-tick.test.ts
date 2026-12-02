import type { DraftInvoiceLine } from '@dawa/ingest';
import { describe, expect, it } from 'vitest';
import {
  buildNewBatchLine,
  buildUseScannedPatch,
  resolveScanToTick,
  sameExpiry,
  type ScanTickLine,
  type ScanTickScan,
} from './scan-to-tick.js';

function line(over: Partial<ScanTickLine> = {}): ScanTickLine {
  return {
    batchNo: '',
    expiryDate: null,
    verified: false,
    matchedProductId: 'p1',
    gtin: null,
    ...over,
  };
}

function scan(over: Partial<ScanTickScan> = {}): ScanTickScan {
  return { productId: 'p1', gtin: '06161100123456', batchNo: null, expiryDateIso: null, ...over };
}

describe('resolveScanToTick', () => {
  it('prefers the exact batch match over an earlier product-only match', () => {
    const lines = [
      line({ batchNo: 'A1', expiryDate: '2027-01-31' }),
      line({ batchNo: 'B2', expiryDate: '2028-02-29' }),
    ];
    const out = resolveScanToTick(lines, scan({ batchNo: 'B2', expiryDateIso: '2028-02-29' }));
    expect(out).toMatchObject({ kind: 'verified', lineIndex: 1, alreadyVerified: false });
    if (out.kind === 'verified') {
      // Batch and expiry already equal: nothing is rewritten.
      expect(out.patch).toEqual({ verified: true, gtin: '06161100123456' });
    }
  });

  it('matches the batch case/space/dash-insensitively and does not rewrite it', () => {
    const out = resolveScanToTick([line({ batchNo: 'AB-12' })], scan({ batchNo: 'ab 12' }));
    expect(out).toMatchObject({ kind: 'verified', lineIndex: 0 });
    if (out.kind === 'verified') expect(out.patch.batchNo).toBeUndefined();
  });

  it('does not strip a real leading BN when matching', () => {
    const lines = [line({ batchNo: '2301' }), line({ batchNo: 'BN2301' })];
    const out = resolveScanToTick(lines, scan({ batchNo: 'BN2301' }));
    expect(out).toMatchObject({ kind: 'verified', lineIndex: 1 });
  });

  it('scanning batch B never rewrites an unverified batch-A line: it asks the user', () => {
    const lines = [line({ batchNo: 'A1', expiryDate: '2027-01-31' })];
    const out = resolveScanToTick(lines, scan({ batchNo: 'B2', expiryDateIso: '2028-02-29' }));
    expect(out.kind).toBe('conflict');
    if (out.kind === 'conflict') {
      expect(out.reason).toBe('batch-mismatch');
      expect(out.lineIndex).toBe(0);
      expect(out.conflicts).toEqual([
        { field: 'batchNo', lineValue: 'A1', scannedValue: 'B2' },
        { field: 'expiryDate', lineValue: '2027-01-31', scannedValue: '2028-02-29' },
      ]);
    }
    // The input line objects are untouched.
    expect(lines[0]).toMatchObject({ batchNo: 'A1', expiryDate: '2027-01-31', verified: false });
  });

  it('only targets unverified lines for the same product', () => {
    const lines = [
      line({ batchNo: 'A1', verified: true }),
      line({ batchNo: 'A2', verified: false }),
    ];
    const out = resolveScanToTick(lines, scan({ batchNo: 'C3' }));
    expect(out).toMatchObject({ kind: 'conflict', reason: 'batch-mismatch', lineIndex: 1 });
  });

  it('flags a new batch when every line of the product is already verified', () => {
    const lines = [line({ batchNo: 'A1', verified: true })];
    const out = resolveScanToTick(lines, scan({ batchNo: 'C3' }));
    expect(out).toMatchObject({ kind: 'conflict', reason: 'all-lines-verified', lineIndex: null });
  });

  it('fills a blank batch and blank expiry on an unverified line', () => {
    const out = resolveScanToTick(
      [line()],
      scan({ batchNo: 'Batch No. AMX2802', expiryDateIso: '2028-02-29' }),
    );
    expect(out).toMatchObject({ kind: 'verified', lineIndex: 0 });
    if (out.kind === 'verified') {
      expect(out.patch).toEqual({
        verified: true,
        batchNo: 'AMX2802',
        expiryDate: '2028-02-29',
        gtin: '06161100123456',
      });
    }
  });

  it('prefers an unverified blank-batch line over a differing-batch line', () => {
    const lines = [line({ batchNo: 'A1' }), line({ batchNo: '' })];
    const out = resolveScanToTick(lines, scan({ batchNo: 'B2' }));
    expect(out).toMatchObject({ kind: 'verified', lineIndex: 1 });
  });

  it('flags an expiry mismatch on an exact batch match instead of overwriting', () => {
    const out = resolveScanToTick(
      [line({ batchNo: 'A1', expiryDate: '2027-01-31' })],
      scan({ batchNo: 'A1', expiryDateIso: '2028-05-31' }),
    );
    expect(out).toMatchObject({ kind: 'conflict', reason: 'expiry-mismatch', lineIndex: 0 });
  });

  it('accepts a month-end invoice expiry versus a precise scanned date in that month', () => {
    expect(sameExpiry('2028-02-29', '2028-02-29')).toBe(true);
    expect(sameExpiry('2027-06-30', '2027-06-30')).toBe(true);
    expect(sameExpiry('2027-06-30', '2027-06-15')).toBe(true);
    expect(sameExpiry('2027-06-10', '2027-06-15')).toBe(false);
    expect(sameExpiry('2027-06-30', '2027-07-30')).toBe(false);
    const out = resolveScanToTick(
      [line({ batchNo: 'A1', expiryDate: '2027-06-30' })],
      scan({ batchNo: 'A1', expiryDateIso: '2027-06-15' }),
    );
    expect(out.kind).toBe('verified');
  });

  it('keeps the EARLIER expiry when a month-end invoice date meets a precise date on the box', () => {
    // "EXP 06/2027" on the invoice is stored as 2027-06-30; the box says 15/06/2027.
    for (const [lineBatch, scanBatch] of [
      ['A1', 'A1'], // exact batch match
      ['', 'A1'], // blank-batch line filled from the scan
    ] as const) {
      const out = resolveScanToTick(
        [line({ batchNo: lineBatch, expiryDate: '2027-06-30' })],
        scan({ batchNo: scanBatch, expiryDateIso: '2027-06-15' }),
      );
      expect(out.kind).toBe('verified');
      if (out.kind === 'verified') expect(out.patch.expiryDate).toBe('2027-06-15');
    }
    // the line already has the earlier date: it is never moved later
    const later = resolveScanToTick(
      [line({ batchNo: 'A1', expiryDate: '2027-06-15' })],
      scan({ batchNo: 'A1', expiryDateIso: '2027-06-30' }),
    );
    if (later.kind === 'verified') expect(later.patch.expiryDate).toBeUndefined();
  });

  it('no-batch GS1 scan whose expiry differs from the line is a conflict with no patch', () => {
    const out = resolveScanToTick(
      [line({ batchNo: 'A1', expiryDate: '2027-06-30' })],
      scan({ batchNo: null, expiryDateIso: '2026-01-31' }),
    );
    expect(out).toMatchObject({
      kind: 'conflict',
      reason: 'expiry-mismatch',
      lineIndex: 0,
      conflicts: [{ field: 'expiryDate', lineValue: '2027-06-30', scannedValue: '2026-01-31' }],
    });
    expect(out).not.toHaveProperty('patch');
  });

  it('no-batch GS1 scan in the same month still keeps the earlier expiry', () => {
    const out = resolveScanToTick(
      [line({ batchNo: 'A1', expiryDate: '2027-06-30' })],
      scan({ batchNo: null, expiryDateIso: '2027-06-15' }),
    );
    expect(out.kind).toBe('verified');
    if (out.kind === 'verified') expect(out.patch.expiryDate).toBe('2027-06-15');
  });

  it('ticks the first unverified product line for a plain barcode without touching batch/expiry', () => {
    const lines = [
      line({ batchNo: 'A1', verified: true }),
      line({ batchNo: 'A2', expiryDate: '2027-01-31' }),
    ];
    const out = resolveScanToTick(lines, scan({ gtin: null }));
    expect(out).toMatchObject({ kind: 'verified', lineIndex: 1, patch: { verified: true } });
    if (out.kind === 'verified') {
      expect(out.patch.batchNo).toBeUndefined();
      expect(out.patch.expiryDate).toBeUndefined();
    }
  });

  it('reports no-match when no line matches the product or batch', () => {
    expect(resolveScanToTick([line({ matchedProductId: 'p2' })], scan()).kind).toBe('no-match');
    expect(
      resolveScanToTick([line({ matchedProductId: 'p2' })], scan({ productId: null })).kind,
    ).toBe('no-match');
  });

  it('matches by batch alone when the barcode product is unknown', () => {
    const out = resolveScanToTick(
      [line({ batchNo: 'A1', matchedProductId: 'p9' })],
      scan({ productId: null, batchNo: 'A1' }),
    );
    expect(out).toMatchObject({ kind: 'verified', lineIndex: 0 });
  });

  it('does not match a same-named batch belonging to a different product', () => {
    const out = resolveScanToTick(
      [line({ batchNo: 'A1', matchedProductId: 'p2' })],
      scan({ productId: 'p1', batchNo: 'A1' }),
    );
    expect(out.kind).toBe('no-match');
  });
});

describe('explicit resolution helpers', () => {
  it('"use scanned batch" replaces batch, expiry and gtin and ticks the line', () => {
    expect(buildUseScannedPatch(scan({ batchNo: 'B-2', expiryDateIso: '2028-02-29' }))).toEqual({
      verified: true,
      batchNo: 'B-2',
      expiryDate: '2028-02-29',
      gtin: '06161100123456',
    });
  });

  it('"add as new line" copies product context with zero quantities and an unverified flag', () => {
    const ref: DraftInvoiceLine = {
      rowId: 'r1',
      lineIndex: 0,
      description: 'Amoxil 500',
      packText: '10x10',
      packBaseQty: 100,
      batchNo: 'A1',
      expiryDate: '2027-01-31',
      invoicedQty: 5,
      receivedQty: 5,
      freeQty: 1,
      unitCostUgx: 1000,
      lineTotalUgx: 5000,
      matchedProductId: 'p1',
      verified: true,
    };
    const added = buildNewBatchLine(
      ref,
      scan({ batchNo: 'B2', expiryDateIso: '2028-02-29' }),
      'r2',
      1,
    );
    expect(added).toMatchObject({
      rowId: 'r2',
      lineIndex: 1,
      batchNo: 'B2',
      expiryDate: '2028-02-29',
      matchedProductId: 'p1',
      unitCostUgx: 1000,
      invoicedQty: 0,
      receivedQty: 0,
      freeQty: 0,
      lineTotalUgx: 0,
      verified: false,
    });
    expect(ref.batchNo).toBe('A1');
  });
});

describe('a line marked "No batch on invoice"', () => {
  it('takes its batch and expiry from the pack when the pack is scanned', () => {
    const out = resolveScanToTick(
      [line({ batchNo: '' })],
      scan({ batchNo: 'PK778', expiryDateIso: '2028-03-31' }),
    );
    expect(out).toMatchObject({ kind: 'verified', lineIndex: 0 });
    if (out.kind === 'verified') {
      expect(out.patch).toMatchObject({
        batchNo: 'PK778',
        expiryDate: '2028-03-31',
        verified: true,
      });
    }
  });

  it('is ticked without inventing a batch when the pack carries none (the post step then makes the flagged id)', () => {
    const out = resolveScanToTick([line({ batchNo: '' })], scan({ batchNo: null }));
    expect(out).toMatchObject({ kind: 'verified', lineIndex: 0 });
    if (out.kind === 'verified') expect(out.patch.batchNo).toBeUndefined();
  });
});
