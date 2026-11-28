import { batchNoKey, batchNosEqual, normalizeBatchNo, type DraftInvoiceLine } from '@dawa/ingest';

/**
 * Pure scan-to-tick matching for the GRN draft.
 *
 * Safety rules (final review item 1):
 *  - An exact batch match wins over a product match.
 *  - Among lines of the same product only UNVERIFIED lines are targeted.
 *  - A non-empty batch or expiry that differs from the scan is never overwritten silently; the
 *    caller gets a `conflict` outcome and the user must choose (use scanned / add line / keep).
 */

export interface ScanTickScan {
  /** Catalogue product resolved from the scanned barcode, or null when unknown. */
  productId: string | null;
  /** GTIN-14 read from the scan, if any. */
  gtin: string | null;
  /** Raw batch number from the scan (GS1 AI 10), if any. */
  batchNo: string | null;
  /** Expiry as YYYY-MM-DD (GS1 AI 17), if any. */
  expiryDateIso: string | null;
}

export type ScanTickLine = Pick<
  DraftInvoiceLine,
  'batchNo' | 'expiryDate' | 'verified' | 'matchedProductId' | 'gtin'
>;

export interface ScanTickConflict {
  field: 'batchNo' | 'expiryDate';
  lineValue: string;
  scannedValue: string;
}

export type ScanTickConflictReason = 'batch-mismatch' | 'expiry-mismatch' | 'all-lines-verified';

export type ScanTickOutcome =
  | { kind: 'no-match'; message: string }
  | {
      kind: 'verified';
      lineIndex: number;
      /** Fields to apply to the line (only fills blanks, never overwrites a differing value). */
      patch: Partial<DraftInvoiceLine>;
      alreadyVerified: boolean;
    }
  | {
      kind: 'conflict';
      reason: ScanTickConflictReason;
      /** The line the scan would otherwise have ticked; null when every line is already verified. */
      lineIndex: number | null;
      conflicts: ScanTickConflict[];
      message: string;
    };

function lineProductMatches(line: ScanTickLine, productId: string | null): boolean {
  if (productId === null) return true;
  return line.matchedProductId === productId;
}

/** Same expiry, tolerating a month-end invoice date versus a precise scanned date in that month. */
export function sameExpiry(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.slice(0, 7) !== b.slice(0, 7)) return false;
  const lastDay = (iso: string): boolean => {
    const y = Number(iso.slice(0, 4));
    const m = Number(iso.slice(5, 7));
    const d = Number(iso.slice(8, 10));
    return d === new Date(Date.UTC(y, m, 0)).getUTCDate();
  };
  return lastDay(a) || lastDay(b);
}

function expiryConflict(line: ScanTickLine, scan: ScanTickScan): ScanTickConflict | null {
  if (!scan.expiryDateIso || !line.expiryDate) return null;
  if (sameExpiry(line.expiryDate, scan.expiryDateIso)) return null;
  return { field: 'expiryDate', lineValue: line.expiryDate, scannedValue: scan.expiryDateIso };
}

/** Patch that ticks a line, filling only blank batch / expiry / GTIN. */
function fillBlanksPatch(line: ScanTickLine, scan: ScanTickScan): Partial<DraftInvoiceLine> {
  const patch: Partial<DraftInvoiceLine> = { verified: true };
  if (scan.batchNo && !line.batchNo.trim()) patch.batchNo = normalizeBatchNo(scan.batchNo);
  if (scan.expiryDateIso && !line.expiryDate) patch.expiryDate = scan.expiryDateIso;
  // A month-end invoice date ("06/2027") and the precise date on the box agree on the month, but
  // the box is the truth and the batch must never be sellable past it: keep the EARLIER of the two.
  // Only when both dates agree (sameExpiry); a different date is a conflict the caller must show.
  else if (
    scan.expiryDateIso &&
    line.expiryDate &&
    scan.expiryDateIso < line.expiryDate &&
    sameExpiry(line.expiryDate, scan.expiryDateIso)
  ) {
    patch.expiryDate = scan.expiryDateIso;
  }
  if (scan.gtin && !line.gtin) patch.gtin = scan.gtin;
  return patch;
}

/**
 * Decides what a scan does to the draft GRN lines. Never mutates; the caller applies `patch`
 * (verified) or presents the `conflict` choices.
 */
export function resolveScanToTick(
  lines: readonly ScanTickLine[],
  scan: ScanTickScan,
): ScanTickOutcome {
  const hasBatch = !!scan.batchNo && batchNoKey(scan.batchNo) !== '';

  // 1. Exact batch match (same product when known) always wins.
  if (hasBatch) {
    const exact = lines.findIndex(
      (l) => batchNosEqual(l.batchNo, scan.batchNo) && lineProductMatches(l, scan.productId),
    );
    if (exact >= 0) {
      const line = lines[exact] as ScanTickLine;
      const ec = expiryConflict(line, scan);
      if (ec) {
        return {
          kind: 'conflict',
          reason: 'expiry-mismatch',
          lineIndex: exact,
          conflicts: [ec],
          message: `Batch ${normalizeBatchNo(scan.batchNo ?? '')} is on line ${String(exact + 1)} but its expiry is ${ec.lineValue} on the line and ${ec.scannedValue} on the box.`,
        };
      }
      return {
        kind: 'verified',
        lineIndex: exact,
        patch: fillBlanksPatch(line, scan),
        alreadyVerified: line.verified,
      };
    }
  }

  // 2. No exact batch match: fall back to the product, unverified lines only.
  if (scan.productId === null) {
    return {
      kind: 'no-match',
      message: hasBatch
        ? `no draft GRN line has batch ${normalizeBatchNo(scan.batchNo ?? '')} or a matching product.`
        : 'no draft GRN line matched this barcode.',
    };
  }
  const productLines = lines
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => l.matchedProductId === scan.productId);
  if (productLines.length === 0) {
    return { kind: 'no-match', message: 'no draft GRN line matched this barcode.' };
  }
  const unverified = productLines.filter(({ l }) => !l.verified);

  if (!hasBatch) {
    // Plain barcode / GS1 without a batch: tick the first unverified line, change nothing else.
    const first = unverified[0];
    if (first) {
      const ec = expiryConflict(first.l, scan);
      if (ec) {
        return {
          kind: 'conflict',
          reason: 'expiry-mismatch',
          lineIndex: first.i,
          conflicts: [ec],
          message: `Line ${String(first.i + 1)} has expiry ${ec.lineValue} but the box shows ${ec.scannedValue}.`,
        };
      }
      return {
        kind: 'verified',
        lineIndex: first.i,
        patch: fillBlanksPatch(first.l, scan),
        alreadyVerified: false,
      };
    }
    const lastIdx = (productLines[0] as { i: number }).i;
    return { kind: 'verified', lineIndex: lastIdx, patch: {}, alreadyVerified: true };
  }

  // Scan carries a batch that no line has. Prefer an unverified line with a blank batch.
  const blank = unverified.find(({ l }) => !l.batchNo.trim());
  if (blank) {
    const ec = expiryConflict(blank.l, scan);
    if (ec) {
      return {
        kind: 'conflict',
        reason: 'expiry-mismatch',
        lineIndex: blank.i,
        conflicts: [ec],
        message: `Line ${String(blank.i + 1)} has expiry ${ec.lineValue} but the box shows ${ec.scannedValue}.`,
      };
    }
    return {
      kind: 'verified',
      lineIndex: blank.i,
      patch: fillBlanksPatch(blank.l, scan),
      alreadyVerified: false,
    };
  }

  const target = unverified[0];
  if (target) {
    const conflicts: ScanTickConflict[] = [
      {
        field: 'batchNo',
        lineValue: target.l.batchNo,
        scannedValue: normalizeBatchNo(scan.batchNo ?? ''),
      },
    ];
    const ec = expiryConflict(target.l, scan);
    if (ec) conflicts.push(ec);
    return {
      kind: 'conflict',
      reason: 'batch-mismatch',
      lineIndex: target.i,
      conflicts,
      message: `Scanned batch ${normalizeBatchNo(scan.batchNo ?? '')} does not match line ${String(target.i + 1)} (batch ${target.l.batchNo}).`,
    };
  }

  // Every line of this product is already ticked and none has this batch: a new batch arrived.
  return {
    kind: 'conflict',
    reason: 'all-lines-verified',
    lineIndex: null,
    conflicts: [
      {
        field: 'batchNo',
        lineValue: (productLines[0] as { l: ScanTickLine }).l.batchNo,
        scannedValue: normalizeBatchNo(scan.batchNo ?? ''),
      },
    ],
    message: `Scanned batch ${normalizeBatchNo(scan.batchNo ?? '')} is not on the invoice and every line for this product is already verified.`,
  };
}

/** "Use scanned batch": explicitly replaces the line's batch and expiry with the scan and ticks it. */
export function buildUseScannedPatch(scan: ScanTickScan): Partial<DraftInvoiceLine> {
  const patch: Partial<DraftInvoiceLine> = { verified: true };
  if (scan.batchNo) patch.batchNo = normalizeBatchNo(scan.batchNo);
  if (scan.expiryDateIso) patch.expiryDate = scan.expiryDateIso;
  if (scan.gtin) patch.gtin = scan.gtin;
  return patch;
}

/**
 * "Add as new line": a sibling line for the scanned batch, copying product/cost context from a
 * reference line. Quantities start at 0 and the line is unverified so the user must enter what was
 * physically received before it can be posted meaningfully.
 */
export function buildNewBatchLine(
  reference: DraftInvoiceLine,
  scan: ScanTickScan,
  rowId: string,
  lineIndex: number,
): DraftInvoiceLine {
  return {
    ...reference,
    rowId,
    lineIndex,
    batchNo: scan.batchNo ? normalizeBatchNo(scan.batchNo) : '',
    expiryDate: scan.expiryDateIso ?? null,
    gtin: scan.gtin ?? reference.gtin ?? null,
    invoicedQty: 0,
    receivedQty: 0,
    freeQty: 0,
    lineTotalUgx: 0,
    discrepancyReason: null,
    verified: false,
  };
}
