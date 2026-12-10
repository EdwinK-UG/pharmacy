import * as XLSX from 'xlsx';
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
export function readInvoiceQty(raw: string): {
  qty: number;
  issue: QtyReadIssue | null;
  unitWord: boolean;
} {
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
 * Parses the first worksheet of an `.xlsx` / `.xls` buffer into a 2D string table.
 */
export function parseXlsxBuffer(data: ArrayBuffer | Uint8Array): string[][] {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const workbook = XLSX.read(bytes, { type: 'array', raw: false });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) return [];
  const sheet = workbook.Sheets[firstSheetName];
  if (!sheet) return [];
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
    // Free goods that cannot be read are left at 0 and amber; the paid quantity carries the issue.
    const freeQty = free.qty;
    // Prices as whole UGX, reading dot thousands ("18.500") and the "/-" suffix (R5-M2, R5-S2).
    const costRaw = cell(columnMap.unitCostUgx);
    const cost = normalizeUgxCell(costRaw);
    const unitCostUgx = cost ?? 0;
    const totalRaw = cell(columnMap.lineTotalUgx);
    const total = totalRaw.length > 0 ? normalizeUgxCell(totalRaw) : null;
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
