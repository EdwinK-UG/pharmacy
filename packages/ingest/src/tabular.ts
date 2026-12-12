import * as XLSX from 'xlsx';
import { excelSerialToDateParts } from './legacy/expiry.js';
import { parseQuantity } from './legacy/money.js';
import {
  normalizeBatchNo,
  normalizeExpiry,
  normalizePack,
  normalizeUgxCell,
} from './normalizers.js';
import type {
  CellConfidence,
  CsvColumnMap,
  DraftInvoice,
  DraftInvoiceLine,
  ExtractionTier,
  QtyReadIssue,
} from './types.js';

/**
 * A quantity cell of a supplier CSV/Excel invoice, read as the number it is (review R5-M2):
 * "10.00" is ten (it was 1,000), "12 tabs" is 12. Blank is 0. Anything that is not a whole,
 * non-negative number ("2.5", "-2", "1O") is never turned into another number: it reads as 0 with
 * an issue, so the cell is amber and the line cannot be posted until the clerk types it.
 */
/** "-", "–" or "—" alone in a cell, with any spaces around it. */
const LONE_DASH = /^\s*[-\u2013\u2014]\s*$/;
/** Currency text before or after the amount: UGX, USh, UShs, Sh, Shs, with or without a dot. */
const CURRENCY_BEFORE = /^(?:UGX|USHS?|SHS?)\.?\s*/i;
const CURRENCY_AFTER = /\s*(?:UGX|USHS?|SHS?)\.?$/i;

export function readInvoiceQty(raw: string): {
  qty: number;
  issue: QtyReadIssue | null;
  unitWord: boolean;
} {
  // A lone dash means none (Excel's Accounting format saves a zero as " - "): 0, no hold.
  if (LONE_DASH.test(raw)) return { qty: 0, issue: null, unitWord: false };
  const q = parseQuantity(raw);
  if (q.blank) return { qty: 0, issue: null, unitWord: false };
  if (q.exact === null)
    return { qty: 0, issue: { raw, reason: 'unreadable', parsedAs: 0 }, unitWord: false };
  if (q.exact < 0)
    return { qty: 0, issue: { raw, reason: 'negative', parsedAs: 0 }, unitWord: false };
  const whole = Math.round(q.exact);
  if (Math.abs(q.exact - whole) >= 1e-6) {
    return { qty: 0, issue: { raw, reason: 'not_whole', parsedAs: 0 }, unitWord: false };
  }
  return { qty: whole, issue: null, unitWord: q.unitWord !== null };
}

/**
 * A price or amount cell of a supplier CSV/Excel invoice, as whole UGX (PR #170 review). Unlike a
 * photo, a spreadsheet cell holds the number itself, so a plain decimal is a decimal:
 * "2083.3333333333335" (an Excel `=25000/12`) is 2,083 and "1234.567" is 1,235, never 1,000 times
 * that. Thousands grouping ("18.500", "1,250", "1.234.567") is read as thousands; with both "," and
 * "." in the cell the last one is the decimal point. Anything else goes through the OCR repairs of
 * `normalizeUgxCell`. Null when the cell still cannot be read.
 */
export function readInvoiceMoney(raw: string): number | null {
  // A lone dash means none, as in a quantity cell (PR #170 review).
  if (LONE_DASH.test(raw)) return 0;
  // "USh. 1000", "1000 UGX", "UShs 2,500", "500/= UGX" (PR #170 review, as R5-N2 on move-in).
  const label = raw
    .trim()
    .replace(CURRENCY_BEFORE, '')
    .replace(/\/[=-]+$/, '')
    .replace(CURRENCY_AFTER, '')
    .replace(/\/[=-]+$/, '');
  const t = label.replace(/\s+/g, '');
  if (/^\d+(?:[.,]\d+)*$/.test(t)) {
    const toWhole = (text: string): number | null => {
      const n = Math.round(Number(text));
      return Number.isSafeInteger(n) ? n : null;
    };
    const lastDot = t.lastIndexOf('.');
    const lastComma = t.lastIndexOf(',');
    if (lastDot >= 0 && lastComma >= 0) {
      // Both kinds: the last one is the decimal point, the other groups thousands.
      const point = Math.max(lastDot, lastComma);
      const intPart = t.slice(0, point).replace(/[.,]/g, '');
      return toWhole(`${intPart}.${t.slice(point + 1)}`);
    }
    const sep = lastDot >= 0 ? '.' : lastComma >= 0 ? ',' : null;
    if (sep === null) return toWhole(t);
    const grouped = sep === '.' ? /^\d{1,3}(?:\.\d{3})+$/ : /^\d{1,3}(?:,\d{3})+$/;
    if (grouped.test(t)) return toWhole(t.split(sep).join(''));
    // One separator that is not thousands grouping: a decimal point. A comma before 3 or more
    // digits ("1,2500") is neither a decimal an Excel number writes nor thousands: held.
    if (t.indexOf(sep) === t.lastIndexOf(sep)) {
      if (sep === ',' && t.length - t.indexOf(',') - 1 >= 3) return null;
      return toWhole(t.replace(sep, '.'));
    }
  }
  return normalizeUgxCell(label);
}

/**
 * RFC-4180 compliant CSV parser supporting quoted fields, embedded commas, and CRLF/LF.
 */
export function parseCsvText(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  const text = csvText.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i++;
      }
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) {
      rows.push(row);
    }
  }
  return rows;
}

/**
 * A date-typed cell (an expiry, an invoice date) is a number in Excel: day 46568 is 30 June 2027.
 * Read as text it would be "46568", which no date reader takes, so the clerk typed every expiry by
 * hand (review R5-S1). It becomes `YYYY-MM-DD`, or `YYYY-MM` when the cell shows only month and
 * year, which the expiry and date readers take as they are. The date comes from the serial itself,
 * never from Excel's display text: that would be the US `m/d/yy` and swap day and month.
 */
function dateFormatKind(fmt: string): 'date' | 'month' | null {
  // Quoted text, escaped characters and [colour]/[$-locale] tags are not date parts.
  const parts = fmt
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '')
    .toLowerCase();
  const day = parts.includes('d');
  const year = parts.includes('y');
  // "m" alone could be minutes (h:mm), so a date format needs a day or a year.
  if (!day && !year) return null;
  return year && !day ? 'month' : 'date';
}

function datesAsIsoText(sheet: XLSX.WorkSheet): void {
  for (const [address, cell] of Object.entries(sheet)) {
    if (address.startsWith('!')) continue;
    const c = cell as XLSX.CellObject;
    if (c.t !== 'n' || typeof c.v !== 'number' || typeof c.z !== 'string') continue;
    const kind = dateFormatKind(c.z);
    if (!kind) continue;
    // Below 1 is a time of day, not a date: leave it as the number it is.
    const parts = c.v >= 1 ? excelSerialToDateParts(c.v) : null;
    if (!parts) continue;
    const yyyy = String(parts.year).padStart(4, '0');
    const mm = String(parts.month).padStart(2, '0');
    const dd = String(parts.day).padStart(2, '0');
    c.t = 's';
    c.v = kind === 'month' ? `${yyyy}-${mm}` : `${yyyy}-${mm}-${dd}`;
    delete c.w;
  }
}

/**
 * Parses the first worksheet of an `.xlsx` / `.xls` buffer into a 2D string table.
 */
export function parseXlsxBuffer(data: ArrayBuffer | Uint8Array): string[][] {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  // `cellNF` keeps each cell's number format, so a date-typed cell can be told from a number.
  const workbook = XLSX.read(bytes, { type: 'array', raw: false, cellNF: true });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) return [];
  const sheet = workbook.Sheets[firstSheetName];
  if (!sheet) return [];
  datesAsIsoText(sheet);
  const rawRows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    defval: '',
    blankrows: false,
  });
  return rawRows
    .map((r) => (Array.isArray(r) ? r.map((cell) => String(cell ?? '').trim()) : []))
    .filter((r) => r.some((cell) => cell.length > 0));
}

/**
 * Auto-infers a column mapping from header row labels (for the CSV/XLSX import wizard).
 */
export function inferColumnMapping(headers: readonly string[]): CsvColumnMap {
  const lower = headers.map((h) => h.trim().toLowerCase());
  const findIdx = (patterns: RegExp[]): number | null => {
    for (const pat of patterns) {
      const idx = lower.findIndex((h) => pat.test(h));
      if (idx >= 0) return idx;
    }
    return null;
  };

  return {
    description: findIdx([/desc/, /item/, /product/, /drug/, /name/, /particular/]) ?? 0,
    pack: findIdx([/pack/, /uom/, /unit/, /size/]),
    batchNo: findIdx([/batch/, /lot/, /\bb\.?no\b/]),
    expiryDate: findIdx([/exp/, /expiry/, /best\s*before/]),
    invoicedQty: findIdx([/\bqty\b/, /quantity/, /invoiced/, /units/]) ?? 1,
    freeQty: findIdx([/free/, /bonus/]),
    unitCostUgx: findIdx([/cost/, /rate/, /unit\s*price/, /price/]) ?? 2,
    lineTotalUgx: findIdx([/amount/, /total/, /ext/]),
    supplierCode: findIdx([/code/, /sku/, /item\s*no/]),
    gtin: findIdx([/gtin/, /barcode/, /ean/]),
  };
}

/**
 * Converts tabular CSV/XLSX rows (header row + data rows) into a DraftInvoice using a column map.
 */
export function extractInvoiceFromTableRows(
  rows: readonly (readonly string[])[],
  columnMap: CsvColumnMap,
  meta?: {
    sourceTier?: ExtractionTier;
    supplierName?: string;
    invoiceNo?: string;
    invoiceDate?: string | null;
    skipHeaderRow?: boolean;
  },
): DraftInvoice & { confidences: CellConfidence[] } {
  const startRow = meta?.skipHeaderRow === false ? 0 : 1;
  const lines: DraftInvoiceLine[] = [];
  const confidences: CellConfidence[] = [];

  for (let r = startRow; r < rows.length; r++) {
    const row = rows[r];
    if (!row) continue;
    const cell = (idx: number | null | undefined): string =>
      idx !== null && idx !== undefined && idx >= 0 && idx < row.length
        ? (row[idx] ?? '').trim()
        : '';

    const description = cell(columnMap.description);
    if (
      !description ||
      /^(?:grand\s+|net\s+|sub[\s-]*)?total\b/i.test(description) ||
      /^(?:vat|tax|discount|balance\s*due)\b/i.test(description)
    ) {
      continue;
    }

    const packRaw = cell(columnMap.pack);
    const pack = normalizePack(packRaw);
    const batchRaw = cell(columnMap.batchNo);
    const batchNo = normalizeBatchNo(batchRaw);
    const expRaw = cell(columnMap.expiryDate);
    const expiryDate = expRaw ? normalizeExpiry(expRaw) : null;

    const qtyRaw = cell(columnMap.invoicedQty);
    const qty = readInvoiceQty(qtyRaw);
    const invoicedQty = qty.qty;
    const freeRaw = cell(columnMap.freeQty);
    const free = readInvoiceQty(freeRaw);
    // Free goods that cannot be read are left at 0 with their own issue: the line is held until
    // the clerk types them (PR #170 review), so they are never lost on posting.
    const freeQty = free.qty;
    // Prices as whole UGX, reading decimals, dot thousands ("18.500") and the "/-" suffix (R5-M2,
    // R5-S2, PR #170 review).
    const costRaw = cell(columnMap.unitCostUgx);
    const cost = costRaw.length > 0 ? readInvoiceMoney(costRaw) : null;
    const unitCostUgx = cost ?? 0;
    const totalRaw = cell(columnMap.lineTotalUgx);
    const total = totalRaw.length > 0 ? readInvoiceMoney(totalRaw) : null;
    const lineTotalUgx = total ?? invoicedQty * unitCostUgx;

    const lineIndex = lines.length;
    lines.push({
      lineIndex,
      supplierCode: cell(columnMap.supplierCode) || null,
      gtin: cell(columnMap.gtin) || null,
      description,
      packText: packRaw || `${String(pack.baseQty)}'s`,
      packBaseQty: pack.baseQty,
      batchNo,
      expiryDate,
      invoicedQty,
      receivedQty: invoicedQty,
      freeQty,
      unitCostUgx,
      lineTotalUgx,
      ...(qty.issue ? { qtyIssue: qty.issue } : {}),
      ...(free.issue ? { freeQtyIssue: free.issue } : {}),
      ...(costRaw && cost === null ? { costIssue: { raw: costRaw, parsedAs: unitCostUgx } } : {}),
      ...(totalRaw && total === null
        ? { amountIssue: { raw: totalRaw, parsedAs: lineTotalUgx } }
        : {}),
      verified: false,
    });

    confidences.push(
      { lineIndex, field: 'description', confidence: 1, rawText: description },
      { lineIndex, field: 'pack', confidence: packRaw ? 1 : 0.7, rawText: packRaw },
      { lineIndex, field: 'batchNo', confidence: batchNo ? 1 : 0.6, rawText: batchRaw },
      { lineIndex, field: 'expiryDate', confidence: expiryDate ? 1 : 0.5, rawText: expRaw },
      {
        lineIndex,
        field: 'invoicedQty',
        // amber (under 0.85) when the quantity was not read, or read through a unit word
        confidence: qty.issue ? 0 : invoicedQty <= 0 ? 0.5 : qty.unitWord ? 0.8 : 1,
        rawText: qtyRaw,
      },
      {
        lineIndex,
        field: 'freeQty',
        confidence: free.issue ? 0 : 1,
        rawText: freeRaw,
      },
      {
        lineIndex,
        field: 'unitCostUgx',
        confidence: costRaw && cost === null ? 0 : unitCostUgx > 0 ? 1 : 0.5,
        rawText: costRaw,
      },
      {
        lineIndex,
        field: 'lineTotalUgx',
        confidence: totalRaw && total === null ? 0 : 1,
        rawText: totalRaw || String(lineTotalUgx),
      },
    );
  }

  const subtotalUgx = lines.reduce((sum, l) => sum + l.lineTotalUgx, 0);
  return {
    sourceTier: meta?.sourceTier ?? 'T0_CSV',
    supplierName: meta?.supplierName ?? '',
    invoiceNo: meta?.invoiceNo ?? '',
    invoiceDate: meta?.invoiceDate ?? null,
    subtotalUgx,
    discountUgx: 0,
    taxUgx: 0,
    totalUgx: subtotalUgx,
    lines,
    confidences,
  };
}
