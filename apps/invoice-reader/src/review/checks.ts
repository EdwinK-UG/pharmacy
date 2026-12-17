import type { CellConfidence, CellFieldName, DraftInvoice, DraftInvoiceLine } from '@dawa/ingest';
import { effectivePackBaseQty } from '../export/writer.js';
import { packSizeFromName, parsePackBaseQty } from '../matching/pack-size.js';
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
 * - Flags `pack` when the entered pack text cannot be parsed, or when `requirePackSize` is set
 *   (active export format uses base-unit columns) and the line has no known pack size.
 */
export function computeActiveAmberFields(
  line: ReaderInvoiceLine,
  options: { requirePackSize?: boolean } = {},
): CellFieldName[] {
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

  const parsedPack = parsePackBaseQty(line.packText);
  if (parsedPack.invalid) {
    set.add('pack');
  } else if (options.requirePackSize && effectivePackBaseQty(line) === null) {
    set.add('pack');
  }

  if (!line.description || line.description.trim() === '') {
    set.add('description');
  }
  if (line.qty === null || line.qty <= 0) {
    set.add('invoicedQty');
  }

  return [...set];
}

export function countUncheckedLines(
  invoice: ReaderInvoice,
  options: { requirePackSize?: boolean } = {},
): number {
  return invoice.lines.filter(
    (line) => !line.confirmed || computeActiveAmberFields(line, options).length > 0,
  ).length;
}

export function canExportInvoice(
  invoice: ReaderInvoice,
  options: { requirePackSize?: boolean } = {},
): {
  allowed: boolean;
  reason: string | null;
} {
  if (invoice.lines.length === 0) {
    return { allowed: false, reason: 'Add at least one invoice line before saving.' };
  }
  const amberLines = invoice.lines.filter((l) => computeActiveAmberFields(l, options).length > 0);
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

/** Formats any Date as YYYY-MM-DD in Africa/Kampala. */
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

/** Formats an ISO timestamp string as YYYY-MM-DD in Africa/Kampala (never UTC). */
export function formatKampalaDate(isoTimestamp: string): string {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) return isoTimestamp.slice(0, 10);
  return kampalaTodayIso(parsed);
}

/**
 * The pack cell exactly as the reader read it. The draft fills an empty pack cell with "1's" for
 * DawaTill's receiving screen; the reader's own record of the cell (its confidence entry) says
 * whether anything was printed there.
 */
function readPackCell(draftLine: DraftInvoiceLine, confidences: readonly CellConfidence[]): string {
  const read = confidences.find((c) => c.lineIndex === draftLine.lineIndex && c.field === 'pack');
  return (read ? read.rawText : draftLine.packText)?.trim() ?? '';
}

/**
 * Pack size for a new line. A pack cell with a number in it is read as typed (unknown forms such as
 * "10 strips" stay null so the person is asked). An empty cell, or one with only a word such as
 * "Pkt", gives no size, so the size is read from the product name when the name says it clearly.
 * Otherwise the size stays unknown; it is never set to 1 by default.
 */
function readLinePack(
  draftLine: DraftInvoiceLine,
  confidences: readonly CellConfidence[],
  description: string,
): { packText: string | null; packBaseQty: number | null; packFromName: boolean } {
  const cell = readPackCell(draftLine, confidences);
  if (/\d/.test(cell)) {
    return { packText: cell, packBaseQty: parsePackBaseQty(cell).value, packFromName: false };
  }
  const fromName = packSizeFromName(description);
  if (fromName.value !== null && fromName.text !== null) {
    return { packText: fromName.text, packBaseQty: fromName.value, packFromName: true };
  }
  return { packText: null, packBaseQty: null, packFromName: false };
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
  const { packText, packBaseQty, packFromName } = readLinePack(draftLine, confidences, description);
  // A size read from the name is shown amber so the person looks at it before ticking the line.
  if (packFromName) uncertainSet.add('pack');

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
    ...(packFromName ? { packFromName: true } : {}),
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
