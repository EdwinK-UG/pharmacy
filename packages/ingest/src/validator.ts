import type { DraftInvoice } from './types.js';

export type ValidationSeverity = 'error' | 'warning';

export type ValidationCode =
  | 'ARITHMETIC_LINE_MISMATCH'
  | 'ARITHMETIC_TOTAL_MISMATCH'
  | 'DUPLICATE_INVOICE'
  | 'EXPIRED_STOCK'
  | 'SHORT_EXPIRY'
  | 'MISSING_EXPIRY'
  | 'MEDICINE_NO_EXPIRY'
  | 'MISSING_BATCH'
  | 'AUTO_BATCH'
  | 'UNMATCHED_PRODUCT'
  | 'PRICE_CHANGE_ALERT'
  | 'DISCREPANCY_NO_REASON'
  | 'UNVERIFIED_LINE'
  | 'QTY_NOT_READ'
  | 'PRICE_NOT_READ';

export interface GrnValidationIssue {
  code: ValidationCode;
  severity: ValidationSeverity;
  lineIndex?: number;
  message: string;
}

export interface GrnValidationResult {
  canPost: boolean;
  errors: GrnValidationIssue[];
  warnings: GrnValidationIssue[];
}

function addMonthsIso(isoDate: string, months: number): string {
  const parts = isoDate.split('-');
  const y = Number.parseInt(parts[0] ?? '2026', 10);
  const m = Number.parseInt(parts[1] ?? '1', 10);
  const d = Number.parseInt(parts[2] ?? '1', 10);
  const dt = new Date(Date.UTC(y, m - 1 + months, d));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${String(yy).padStart(4, '0')}-${mm}-${dd}`;
}

/**
 * Validates a draft GRN before posting per PLAN §5.1 step 5:
 * - Arithmetic: qty * unitCost = lineTotal, sum(lines) - discount + tax = total
 * - Duplicate invoice: same (supplierId, invoiceNo) already posted
 * - Expiry plausibility: expired -> hard error; < minShelfLifeMonths (default 6) -> warning
 * - Price change vs last purchase cost above threshold (default ±10%) -> warning
 */
export function validateDraftGrn(params: {
  draft: DraftInvoice;
  supplierId: string;
  asOfDateIso: string; // YYYY-MM-DD in Africa/Kampala
  existingSupplierInvoiceNos: readonly string[];
  lastCostPerBaseUnitByProductId: ReadonlyMap<string, number>;
  minShelfLifeMonths?: number;
  priceChangeThresholdPct?: number;
  /** The owner allows automatic batch ids (`receiving.autoBatchId`). Default: not allowed. */
  autoBatchAllowed?: boolean;
  /** Products that are NOT medicines (device, cosmetic, supplement, other): they may have no expiry. */
  expiryOptionalProductIds?: ReadonlySet<string>;
}): GrnValidationResult {
  const {
    draft,
    supplierId,
    asOfDateIso,
    existingSupplierInvoiceNos,
    lastCostPerBaseUnitByProductId,
    minShelfLifeMonths = 6,
    priceChangeThresholdPct = 10,
    autoBatchAllowed = false,
    expiryOptionalProductIds = new Set<string>(),
  } = params;

  const issues: GrnValidationIssue[] = [];
  const minExpiryCutoff = addMonthsIso(asOfDateIso, minShelfLifeMonths);

  // 1. Duplicate invoice check
  if (supplierId && draft.invoiceNo.trim()) {
    const normInv = draft.invoiceNo.trim().toLowerCase();
    const isDup = existingSupplierInvoiceNos.some((n) => n.trim().toLowerCase() === normInv);
    if (isDup) {
      issues.push({
        code: 'DUPLICATE_INVOICE',
        severity: 'error',
        message: `Duplicate invoice "${draft.invoiceNo}" has already been posted for this supplier.`,
      });
    }
  }

  let computedSubtotal = 0;

  for (const line of draft.lines) {
    // 2a. A quantity the reader could not take as a whole number ("2.5", "-2", "1O") was put on the
    // line as 0: it waits for the clerk to type the real quantity (review R5-M2).
    if (line.qtyIssue && line.invoicedQty === line.qtyIssue.parsedAs) {
      issues.push({
        code: 'QTY_NOT_READ',
        severity: 'error',
        lineIndex: line.lineIndex,
        message: `Line ${String(line.lineIndex + 1)} (${line.description}): the quantity "${line.qtyIssue.raw}" could not be read as a whole number. Type the quantity from the invoice.`,
      });
    }
    // Free goods the reader could not take as a whole number wait the same way (PR #170 review).
    if (line.freeQtyIssue && line.freeQty === line.freeQtyIssue.parsedAs) {
      issues.push({
        code: 'QTY_NOT_READ',
        severity: 'error',
        lineIndex: line.lineIndex,
        message: `Line ${String(line.lineIndex + 1)} (${line.description}): the free quantity "${line.freeQtyIssue.raw}" could not be read as a whole number. Type the free quantity from the invoice.`,
      });
    }
    // A price that could not be read is 0 until the clerk types it; an amount that could not be
    // read is qty x price until the clerk has checked it and ticked the line.
    if (line.costIssue && line.unitCostUgx === line.costIssue.parsedAs) {
      issues.push({
        code: 'PRICE_NOT_READ',
        severity: 'error',
        lineIndex: line.lineIndex,
        message: `Line ${String(line.lineIndex + 1)} (${line.description}): the price "${line.costIssue.raw}" could not be read. Type the price from the invoice.`,
      });
    }
    if (line.amountIssue && !line.verified) {
      issues.push({
        code: 'PRICE_NOT_READ',
        severity: 'error',
        lineIndex: line.lineIndex,
        message: `Line ${String(line.lineIndex + 1)} (${line.description}): the amount "${line.amountIssue.raw}" could not be read. Check the amount against the invoice, then tick the line.`,
      });
    }

    // 2. Line arithmetic check. More than 1 % off is a misread number (a quantity 100 times too
    // big, a price missing a zero), so it holds the posting; a smaller gap is supplier rounding.
    const expectedLineTotal = line.invoicedQty * line.unitCostUgx;
    if (expectedLineTotal !== line.lineTotalUgx) {
      const gap = Math.abs(expectedLineTotal - line.lineTotalUgx);
      // A rate rounded to whole UGX ("33.45" read as 33) can be off by up to half a shilling per
      // unit (PR #170 review); a misread quantity or price is far more than that.
      const tolerance = Math.max(
        0.01 * Math.max(expectedLineTotal, line.lineTotalUgx),
        Math.ceil(line.invoicedQty / 2),
      );
      issues.push({
        code: 'ARITHMETIC_LINE_MISMATCH',
        severity: gap > tolerance ? 'error' : 'warning',
        lineIndex: line.lineIndex,
        message: `Line ${String(line.lineIndex + 1)} (${line.description}): ${String(line.invoicedQty)} × UGX ${line.unitCostUgx.toLocaleString()} = UGX ${expectedLineTotal.toLocaleString()}, invoice shows UGX ${line.lineTotalUgx.toLocaleString()}.`,
      });
    }
    computedSubtotal += line.lineTotalUgx;

    // 3. Product & batch completeness
    if (!line.matchedProductId) {
      issues.push({
        code: 'UNMATCHED_PRODUCT',
        severity: 'error',
        lineIndex: line.lineIndex,
        message: `Line ${String(line.lineIndex + 1)} (${line.description}): select a catalogue product, or choose + New product.`,
      });
    }
    if (!line.batchNo.trim()) {
      const where = `Line ${String(line.lineIndex + 1)} (${line.description})`;
      if (line.noBatchOnInvoice && autoBatchAllowed) {
        // Not a block: the delivery goes in under a made-up id that is flagged as automatic.
        issues.push({
          code: 'AUTO_BATCH',
          severity: 'warning',
          lineIndex: line.lineIndex,
          message: `${where}: no batch number, so an automatic batch id (NB-...) will be made and flagged. Scan or type the batch from the pack to use the real one. A recall cannot find an automatic batch by number. The expiry is still required.`,
        });
      } else if (line.noBatchOnInvoice) {
        issues.push({
          code: 'MISSING_BATCH',
          severity: 'error',
          lineIndex: line.lineIndex,
          message: `${where}: marked "No batch on invoice", but there is no batch yet. Scan the pack or type the batch from it, or ask the owner to allow automatic batch ids (Settings, Receiving).`,
        });
      } else {
        issues.push({
          code: 'MISSING_BATCH',
          severity: 'error',
          lineIndex: line.lineIndex,
          message: `${where}: batch number is required. Type it from the invoice or the pack, scan the pack, or tick "No batch on invoice" if neither shows one.`,
        });
      }
    }

    // 4. Expiry plausibility (built-in safety block for expired; warning for short-dated)
    const noExpiryOk =
      line.noExpiry === true &&
      line.matchedProductId !== undefined &&
      line.matchedProductId !== null &&
      expiryOptionalProductIds.has(line.matchedProductId);
    if (line.noExpiry === true && !noExpiryOk) {
      issues.push({
        code: 'MEDICINE_NO_EXPIRY',
        severity: 'error',
        lineIndex: line.lineIndex,
        message: `Line ${String(line.lineIndex + 1)} (${line.description}): only a medical device, cosmetic, supplement or other non-medicine item may have no expiry. A medicine needs its expiry date.`,
      });
    } else if (noExpiryOk) {
      // Fine: stock with no expiry is sold oldest received first, after any dated stock.
    } else if (!line.expiryDate) {
      issues.push({
        code: 'MISSING_EXPIRY',
        severity: 'error',
        lineIndex: line.lineIndex,
        message: `Line ${String(line.lineIndex + 1)} (${line.description}): valid expiry date is required.`,
      });
    } else if (line.expiryDate < asOfDateIso) {
      issues.push({
        code: 'EXPIRED_STOCK',
        severity: 'error',
        lineIndex: line.lineIndex,
        message: `Line ${String(line.lineIndex + 1)} (${line.description}): SAFETY BLOCK — batch ${line.batchNo} expired on ${line.expiryDate}.`,
      });
    } else if (line.expiryDate < minExpiryCutoff) {
      issues.push({
        code: 'SHORT_EXPIRY',
        severity: 'warning',
        lineIndex: line.lineIndex,
        message: `Line ${String(line.lineIndex + 1)} (${line.description}): short-dated expiry ${line.expiryDate} (< ${String(minShelfLifeMonths)} months shelf life).`,
      });
    }

    // 5. Digital tick verification check (PLAN §5.1 step 4)
    if (!line.verified) {
      issues.push({
        code: 'UNVERIFIED_LINE',
        severity: 'error',
        lineIndex: line.lineIndex,
        message: `Line ${String(line.lineIndex + 1)} (${line.description}): confirm cells and tick ✔ before posting.`,
      });
    }

    // 6. Discrepancy reason check (required when received qty != invoiced qty)
    if (line.receivedQty !== line.invoicedQty && !line.discrepancyReason) {
      issues.push({
        code: 'DISCREPANCY_NO_REASON',
        severity: 'error',
        lineIndex: line.lineIndex,
        message: `Line ${String(line.lineIndex + 1)} (${line.description}): received qty (${String(line.receivedQty)}) differs from invoiced (${String(line.invoicedQty)}) — record a discrepancy reason.`,
      });
    }

    // 7. Price-change check vs last purchase cost (per base unit, strict integer half-up arithmetic)
    if (line.matchedProductId && line.packBaseQty > 0 && line.unitCostUgx > 0) {
      const prevBaseCost = lastCostPerBaseUnitByProductId.get(line.matchedProductId);
      if (prevBaseCost && prevBaseCost > 0) {
        const currentBaseCost = Math.floor(
          (line.unitCostUgx + Math.floor(line.packBaseQty / 2)) / line.packBaseQty,
        );
        const diff = currentBaseCost - prevBaseCost;
        const absDeltaPct = Math.floor(
          (Math.abs(diff) * 100 + Math.floor(prevBaseCost / 2)) / prevBaseCost,
        );
        const deltaPct = diff < 0 ? -absDeltaPct : absDeltaPct;
        if (absDeltaPct > priceChangeThresholdPct) {
          const dir = deltaPct > 0 ? `+${String(deltaPct)}%` : `${String(deltaPct)}%`;
          issues.push({
            code: 'PRICE_CHANGE_ALERT',
            severity: 'warning',
            lineIndex: line.lineIndex,
            message: `Line ${String(line.lineIndex + 1)} (${line.description}): cost changed ${dir} vs last purchase (UGX ${prevBaseCost.toLocaleString()} → UGX ${currentBaseCost.toLocaleString()} / base unit).`,
          });
        }
      }
    }
  }

  // 7. Invoice total arithmetic check
  const expectedInvoiceTotal = computedSubtotal - draft.discountUgx + draft.taxUgx;
  if (draft.lines.length > 0 && expectedInvoiceTotal !== draft.totalUgx) {
    issues.push({
      code: 'ARITHMETIC_TOTAL_MISMATCH',
      severity: 'warning',
      message: `Invoice total mismatch: sum of lines − discount + tax = UGX ${expectedInvoiceTotal.toLocaleString()}, invoice total = UGX ${draft.totalUgx.toLocaleString()}.`,
    });
  }

  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');
  return {
    canPost: errors.length === 0 && draft.lines.length > 0,
    errors,
    warnings,
  };
}

/**
 * Computes a markup-based selling price suggestion in integer UGX, rounded half-up to the
 * nearest `roundToUgx` step (default UGX 100).
 */
export function suggestSellingPriceUgx(
  unitCostUgx: number,
  markupPercent: number = 25,
  roundToUgx: number = 100,
): number {
  if (!Number.isSafeInteger(unitCostUgx) || unitCostUgx <= 0) return 0;
  const raw = Math.floor((unitCostUgx * (100 + markupPercent) + 50) / 100);
  if (roundToUgx <= 1) return raw;
  return Math.floor((raw + Math.floor(roundToUgx / 2)) / roundToUgx) * roundToUgx;
}
