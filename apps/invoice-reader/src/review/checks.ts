import type { CellConfidence, CellFieldName, DraftInvoice, DraftInvoiceLine } from '@dawa/ingest';
import { matchLineToClientList } from '../matching/product-list.js';
import type {
  ClientProduct,
  LearnedAlias,
  ReaderInvoice,
  ReaderInvoiceLine,
} from '../model/types.js';

const ARITHMETIC_FIELDS: readonly CellFieldName[] = ['invoicedQty', 'unitCostUgx', 'lineTotalUgx'];

/** Returns true when qty * unitCost !== lineTotal (all three present). */
export function hasLineArithmeticMismatch(
  line: Pick<ReaderInvoiceLine, 'qty' | 'unitCostUgx' | 'lineTotalUgx'>,
): boolean {
  if (line.qty === null || line.unitCostUgx === null || line.lineTotalUgx === null) return false;
  return Math.round(line.qty) * Math.round(line.unitCostUgx) !== Math.round(line.lineTotalUgx);
}

/**
 * Recomputes the amber (uncertain) fields for one line:
 * - Preserves reader-flagged uncertain fields unless the user has already checked them
 * - Always flags `invoicedQty`, `unitCostUgx`, `lineTotalUgx` when `qty * unitCost !== lineTotal`
 * - Flags `batchNo` / `expiryDate` when missing on a medicine line
 */
export function computeActiveAmberFields(line: ReaderInvoiceLine): CellFieldName[] {
  const set = new Set<CellFieldName>();
  const checked = new Set<CellFieldName>(line.checkedFields);

  for (const f of line.uncertainFields) {
    if (!checked.has(f)) set.add(f);
  }

  if (hasLineArithmeticMismatch(line)) {
    for (const f of ARITHMETIC_FIELDS) {
      if (!checked.has(f)) set.add(f);
    }
  }

  if (!line.isNonMedicine) {
    if (!line.batchNo || line.batchNo.trim() === '') {
      if (!checked.has('batchNo')) set.add('batchNo');
    }
    if (!line.expiryDate || line.expiryDate.trim() === '') {
      if (!checked.has('expiryDate')) set.add('expiryDate');
    }
  }

  if (!line.description || line.description.trim() === '') {
    set.add('description');
  }
  if (line.qty === null || line.qty <= 0) {
    set.add('invoicedQty');
  }

  return [...set];
}

export function countUncheckedLines(invoice: ReaderInvoice): number {
  return invoice.lines.filter(
    (line) => !line.confirmed || computeActiveAmberFields(line).length > 0,
  ).length;
}

export function canExportInvoice(invoice: ReaderInvoice): {
  allowed: boolean;
  reason: string | null;
} {
  if (invoice.lines.length === 0) {
    return { allowed: false, reason: 'Add at least one invoice line before saving.' };
  }
  const amberLines = invoice.lines.filter((l) => computeActiveAmberFields(l).length > 0);
  if (amberLines.length > 0) {
    return {
      allowed: false,
      reason: `Check ${amberLines.length} amber line${amberLines.length === 1 ? '' : 's'} first.`,
    };
  }
  const unticked = invoice.lines.filter((l) => !l.confirmed);
  if (unticked.length > 0) {
    return {
      allowed: false,
      reason: `Tick ${unticked.length} line${unticked.length === 1 ? '' : 's'} left to check.`,
    };
  }
  return { allowed: true, reason: null };
}

/**
 * Compares the sum of line totals against the invoice's printed total (if present).
 * Returns a plain-language note when they differ, or null when they match / total absent.
 */
export function invoiceTotalComparisonNote(invoice: ReaderInvoice): string | null {
  if (invoice.invoiceTotalUgx === null) return null;
  const sum = invoice.lines.reduce((acc, l) => acc + (l.lineTotalUgx ?? 0), 0);
  const diff = sum - invoice.invoiceTotalUgx;
  if (diff === 0) return null;
  const fmt = (n: number) => Math.abs(Math.round(n)).toLocaleString('en-US');
  return `Lines add up to UGX ${fmt(sum)}, which is UGX ${fmt(diff)} ${diff > 0 ? 'more' : 'less'} than the invoice total (UGX ${fmt(invoice.invoiceTotalUgx)}).`;
}

/** Today's YYYY-MM-DD in Africa/Kampala. */
export function kampalaTodayIso(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Kampala',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

function toReaderLine(
  draftLine: DraftInvoiceLine,
  index: number,
  confidences: readonly CellConfidence[],
  supplierName: string,
  products: readonly ClientProduct[],
  aliases: readonly LearnedAlias[],
): ReaderInvoiceLine {
  const uncertainSet = new Set<CellFieldName>();
  for (const c of confidences) {
    if (c.lineIndex === draftLine.lineIndex && c.confidence < 0.85) {
      uncertainSet.add(c.field);
    }
  }
  if (draftLine.arithmetic === 'mismatch') {
    for (const f of ARITHMETIC_FIELDS) uncertainSet.add(f);
  }
  if (draftLine.batchStruck) uncertainSet.add('batchNo');

  const description = draftLine.description ?? '';
  const packText = draftLine.packText || null;
  const packBaseQty = draftLine.packBaseQty > 0 ? draftLine.packBaseQty : null;
  const match = matchLineToClientList(
    { description, packText, packBaseQty },
    supplierName,
    products,
    aliases,
  );

  const qty = Number.isFinite(draftLine.invoicedQty) ? draftLine.invoicedQty : null;
  const unitCostUgx = Number.isFinite(draftLine.unitCostUgx) ? draftLine.unitCostUgx : null;
  const lineTotalUgx = Number.isFinite(draftLine.lineTotalUgx)
    ? draftLine.lineTotalUgx
    : qty !== null && unitCostUgx !== null
      ? qty * unitCostUgx
      : null;

  return {
    id: `line-${index + 1}-${Date.now().toString(36)}`,
    lineNo: draftLine.lineIndex + 1,
    description,
    packText,
    packBaseQty,
    batchNo: draftLine.batchNo || null,
    expiryDate: draftLine.expiryDate ?? null,
    qty,
    unitCostUgx,
    lineTotalUgx,
    freeQty: draftLine.freeQty > 0 ? draftLine.freeQty : null,
    discountUgx: null,
    taxUgx: null,
    productCode: match.bestProduct?.productCode ?? null,
    matchedProductName: match.bestProduct?.name ?? null,
    matchedPackBaseQty: match.bestProduct?.packBaseQty ?? null,
    isNonMedicine: Boolean(draftLine.noExpiry),
    uncertainFields: [...uncertainSet],
    checkedFields: [],
    confirmed: false,
  };
}

export function readerInvoiceFromDraft(
  draft: DraftInvoice,
  confidences: readonly CellConfidence[],
  readWith: 'cloud' | 'offline',
  products: readonly ClientProduct[],
  aliases: readonly LearnedAlias[],
  invoiceTotalUgx: number | null = null,
  notes: readonly string[] = [],
): ReaderInvoice {
  const supplierName = draft.supplierName?.trim() || '';
  return {
    id: `inv-${Date.now().toString(36)}`,
    supplierName,
    invoiceNo: draft.invoiceNo?.trim() || '',
    invoiceDate: draft.invoiceDate?.trim() || kampalaTodayIso(),
    invoiceTotalUgx: invoiceTotalUgx ?? (draft.totalUgx > 0 ? draft.totalUgx : null),
    notes: [...notes],
    sourceTier: draft.sourceTier,
    readWith,
    lines: draft.lines.map((line, i) =>
      toReaderLine(line, i, confidences, supplierName, products, aliases),
    ),
  };
}
