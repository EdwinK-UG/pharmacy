import type { ColumnSource, ExportColumnSpec, ExportProfile } from '../model/types.js';

export const DAWATILL_STANDARD_PROFILE_ID = 'dawatill-standard';

export const COLUMN_SOURCE_LABELS: Record<ColumnSource, string> = {
  supplierName: 'Supplier name',
  invoiceNo: 'Invoice number',
  invoiceDate: 'Invoice date',
  lineNo: 'Line number',
  productCode: 'Your product code',
  description: 'Item description',
  packText: 'Pack size',
  qty: 'Quantity (packs)',
  qtyInBaseUnits: 'Quantity (smallest units)',
  unitCostUgx: 'Unit cost (UGX)',
  unitCostPerBaseUnit: 'Cost per smallest unit (UGX)',
  lineTotalUgx: 'Line total (UGX)',
  batchNo: 'Batch number',
  expiryDate: 'Expiry date',
  freeQty: 'Bonus / free quantity',
  discountUgx: 'Discount (UGX)',
  taxUgx: 'Tax (UGX)',
  constant: 'Fixed text',
};

export const ALL_COLUMN_SOURCES: readonly ColumnSource[] = Object.keys(
  COLUMN_SOURCE_LABELS,
) as ColumnSource[];

export const DAWATILL_STANDARD_PROFILE: ExportProfile = {
  id: DAWATILL_STANDARD_PROFILE_ID,
  name: 'DawaTill standard',
  builtIn: true,
  format: 'csv',
  layout: 'flat',
  delimiter: ',',
  encoding: 'utf-8-bom',
  lineEnding: 'crlf',
  includeHeaderRow: true,
  quoteRule: 'as-needed',
  dateFormat: 'YYYY-MM-DD',
  expiryFormat: 'YYYY-MM-DD',
  monthOnlyExpiryDay: 'last',
  moneyThousandsSeparator: false,
  xlsxDateMode: 'text',
  unmatchedLines: 'blank-code',
  columns: [
    { header: 'Supplier', source: 'supplierName' },
    { header: 'Invoice No', source: 'invoiceNo' },
    { header: 'Invoice Date', source: 'invoiceDate' },
    { header: 'Line No', source: 'lineNo' },
    { header: 'Product Code', source: 'productCode' },
    { header: 'Description', source: 'description' },
    { header: 'Pack', source: 'packText' },
    { header: 'Qty', source: 'qty' },
    { header: 'Unit Cost UGX', source: 'unitCostUgx' },
    { header: 'Line Total UGX', source: 'lineTotalUgx' },
    { header: 'Batch No', source: 'batchNo' },
    { header: 'Expiry Date', source: 'expiryDate' },
    { header: 'Free Qty', source: 'freeQty' },
    { header: 'Discount UGX', source: 'discountUgx' },
    { header: 'Tax UGX', source: 'taxUgx' },
  ],
};

export function createCustomProfile(name = 'My system'): ExportProfile {
  return {
    ...DAWATILL_STANDARD_PROFILE,
    id: `custom-${Date.now().toString(36)}`,
    name,
    builtIn: false,
    columns: DAWATILL_STANDARD_PROFILE.columns.map((c) => ({ ...c })),
  };
}

const HEADER_GUESS_RULES: ReadonlyArray<[RegExp, ColumnSource]> = [
  [/\b(supplier|vendor)\b/i, 'supplierName'],
  [/\b(inv(?:oice)?\s*(?:no|num|number|#)|bill\s*no|ref(?:erence)?)\b/i, 'invoiceNo'],
  [/\b(inv(?:oice)?\s*date|bill\s*date|^date$)\b/i, 'invoiceDate'],
  [/\b(line\s*(?:no|#)|s\/?n|row)\b/i, 'lineNo'],
  [/\b(sku|item\s*code|prod(?:uct)?\s*code|code|part\s*no)\b/i, 'productCode'],
  [
    /\b(desc(?:ription)?|item\s*name|product\s*name|medicine|drug|particulars|name)\b/i,
    'description',
  ],
  [/\b(pack(?:\s*size)?|uom|unit)\b/i, 'packText'],
  [/\b(base\s*qty|units\s*qty|pieces)\b/i, 'qtyInBaseUnits'],
  [/\b(free|bonus|foc)\b/i, 'freeQty'],
  [/\b(qty|quantity)\b/i, 'qty'],
  [/\b(unit\s*cost\s*base|cost\s*per\s*unit)\b/i, 'unitCostPerBaseUnit'],
  [/\b(unit\s*(?:cost|price)|rate|cost|price)\b/i, 'unitCostUgx'],
  [/\b(line\s*total|amount|total|net\s*amount)\b/i, 'lineTotalUgx'],
  [/\b(batch|lot)\b/i, 'batchNo'],
  [/\b(exp(?:iry|iration)?(?:\s*date)?)\b/i, 'expiryDate'],
  [/\b(disc(?:ount)?)\b/i, 'discountUgx'],
  [/\b(tax|vat)\b/i, 'taxUgx'],
];

/**
 * Guesses a column mapping from a pharmacy's sample CSV/XLSX header row.
 * Unrecognised headers default to `constant` (blank) so the user can assign them.
 */
export function inferProfileFromHeaders(
  headers: readonly string[],
  name = 'My system',
  format: 'csv' | 'xlsx' = 'csv',
): ExportProfile {
  const columns: ExportColumnSpec[] = headers
    .map((raw) => raw.trim())
    .filter((h) => h.length > 0)
    .map((header) => {
      for (const [re, source] of HEADER_GUESS_RULES) {
        if (re.test(header)) return { header, source };
      }
      return { header, source: 'constant', constant: '' };
    });

  return {
    ...createCustomProfile(name),
    format,
    columns:
      columns.length > 0 ? columns : DAWATILL_STANDARD_PROFILE.columns.map((c) => ({ ...c })),
  };
}

/**
 * Safe, predictable download filename:
 * `<supplier>-<invoiceNo>-<YYYY-MM-DD>.<csv|xlsx>`
 * Strips path separators and unsafe characters.
 */
export function buildSafeFilename(
  supplierName: string,
  invoiceNo: string,
  invoiceDate: string,
  format: 'csv' | 'xlsx',
): string {
  const clean = (s: string, fallback: string) =>
    s
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/[\s_-]+/g, '-')
      .slice(0, 40) || fallback;

  const sup = clean(supplierName, 'supplier');
  const inv = clean(invoiceNo, 'invoice');
  const dt = /^\d{4}-\d{2}-\d{2}$/.test(invoiceDate) ? invoiceDate : clean(invoiceDate, 'undated');
  return `${sup}-${inv}-${dt}.${format}`;
}

/** Duplicate-export fingerprint: supplier + invoiceNo + invoiceDate (case/space normalised). */
export function invoiceFingerprint(
  supplierName: string,
  invoiceNo: string,
  invoiceDate: string,
): string {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  return `${norm(supplierName)}|${norm(invoiceNo)}|${norm(invoiceDate)}`;
}
