import * as XLSX from 'xlsx';
import { parseCsvText } from '../tabular.js';
import type {
  LegacyLot,
  LegacyLotFlag,
  LegacyNegativeStockRecord,
  LegacyProduct,
  LegacySupplier,
  MoveInBundle,
  ParseWarning,
} from './bundle.js';
import { sha256BytesHex } from './bundle.js';
import { cleanDisplayText, cleanGenericName, normalizeNameKey } from './clean.js';
import { normalizeLegacyExpiry, parseStockDate } from './expiry.js';
import {
  parseCostUgx,
  parseQuantity,
  parseSellPriceUgx,
  parseWholesalePriceUgx,
  quantityNote,
  unreadableQuantityWarning,
} from './money.js';

/**
 * Spreadsheet & Layout A Excel inventory export adapters + template generator (section 4).
 *
 * - Reuses the existing `xlsx` library (0.18.5) and `parseCsvText`.
 * - Reads raw Excel cells safely (`cellDates: false`, `cellNF: true`, `raw: true`) so `#VALUE!`,
 *   `#N/A`, time-only values, and negative date serials like `-693626` NEVER crash the reader,
 *   and month-only date formats (`mm/yyyy`, `mmm-yy`, `yyyy-mm`) expand to the last day of the month.
 * - Automatically detects Layout A Excel exports (`Sno`, `Brand Name`, `Quantity Available`,
 *   `Expiry Date`, plus `Formulatiopn` or `Formulation`) and skips column mapping.
 * - Uses the EXACT same `legacyKey = "layout-a|product|" + sno` as the SQL route so importing
 *   one and later the other produces identical product IDs with zero duplicates.
 */

export type RawCell = string | number | boolean | null;

export interface RawSheetData {
  name: string;
  rows: RawCell[][];
  /** Parallel cell number-format strings (`cell.z`) for Excel sheets, used to spot `mm/yyyy` dates. */
  formats?: (string | null)[][];
}

export interface MoveInColumnMap {
  productName: number | null;
  genericName: number | null;
  strength: number | null;
  formOrType: number | null;
  kind: number | null;
  sellingUnit: number | null;
  sellPrice: number | null;
  wholesalePrice: number | null;
  barcode: number | null;
  shelf: number | null;
  batchNo: number | null;
  expiryDate: number | null;
  quantity: number | null;
  costPrice: number | null;
  supplier: number | null;
}

export interface ParsedSpreadsheetPreview {
  isLayoutAExcel: boolean;
  headerRowIndex: number;
  headers: string[];
  inferredMapping: MoveInColumnMap;
  previewRows: string[][];
  totalDataRows: number;
  hasSuppliersSheet: boolean;
}

// ---------------------------------------------------------------------------------------------
// Safe raw Excel / CSV reading
// ---------------------------------------------------------------------------------------------

/**
 * True when an Excel number-format string represents a month+year date WITHOUT a day component
 * (e.g. `mm/yyyy`, `mmm-yy`, `yyyy-mm`, `m/yy`).
 */
export function isMonthOnlyExcelFormat(fmt: string | null | undefined): boolean {
  if (!fmt) return false;
  // Strip quoted literal text, escaped chars, and bracketed locale/colour tags like `[$-409]`
  const stripped = fmt
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '')
    .toLowerCase();
  const hasYear = /y/.test(stripped);
  const hasMonth = /m/.test(stripped);
  const hasDay = /d/.test(stripped);
  return hasYear && hasMonth && !hasDay;
}

/**
 * Safely reads all worksheets of an `.xlsx` / `.xls` buffer into raw cell values
 * (preserving Excel error text like `#VALUE!`, raw numeric date serials without crashing on
 * negative serials like `-693626`, and cell number formats `cell.z`).
 */
export function readXlsxSheetsRaw(data: ArrayBuffer | Uint8Array): RawSheetData[] {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  // Dense sheets (T27 PERF-8): rows of cells, read by index, not one "A1" address string built and
  // looked up per cell. The cells are the same objects; spreadsheet-dense.test.ts holds this to
  // the old reader cell for cell.
  const workbook = XLSX.read(bytes, {
    type: 'array',
    cellDates: false,
    cellNF: true,
    cellText: false,
    raw: true,
    dense: true,
  });

  const sheets: RawSheetData[] = [];
  for (const name of workbook.SheetNames) {
    const sheet = workbook.Sheets[name];
    if (!sheet) continue;
    const ref = sheet['!ref'];
    if (!ref) {
      sheets.push({ name, rows: [], formats: [] });
      continue;
    }
    const range = XLSX.utils.decode_range(ref);
    const dense = sheet as unknown as ReadonlyArray<
      ReadonlyArray<XLSX.CellObject | undefined> | undefined
    >;
    const rows: RawCell[][] = [];
    const formats: (string | null)[][] = [];
    for (let r = range.s.r; r <= range.e.r; r++) {
      const row: RawCell[] = [];
      const fmtRow: (string | null)[] = [];
      let hasAny = false;
      const cells = dense[r];
      for (let c = range.s.c; c <= range.e.c; c++) {
        const cell = cells?.[c];
        if (!cell) {
          row.push(null);
          fmtRow.push(null);
          continue;
        }
        const z = typeof cell.z === 'string' ? cell.z : null;
        fmtRow.push(z);
        if (cell.t === 'e') {
          const errText = cell.w ?? (typeof cell.v === 'string' ? cell.v : '#VALUE!');
          row.push(errText);
          hasAny = true;
        } else if (cell.t === 'n') {
          row.push(typeof cell.v === 'number' ? cell.v : null);
          if (typeof cell.v === 'number') hasAny = true;
        } else if (cell.t === 'b') {
          row.push(Boolean(cell.v));
          hasAny = true;
        } else if (cell.t === 's') {
          const text = String(cell.v ?? '').trim();
          row.push(text.length > 0 ? text : null);
          if (text.length > 0) hasAny = true;
        } else if (cell.t === 'd' && cell.v instanceof Date) {
          row.push(cell.v.toISOString().slice(0, 10));
          hasAny = true;
        } else {
          row.push(null);
        }
      }
      if (hasAny) {
        rows.push(row);
        formats.push(fmtRow);
      }
    }
    sheets.push({ name, rows, formats });
  }
  return sheets;
}

export function readCsvSheetsRaw(csvText: string): RawSheetData[] {
  const rows = parseCsvText(csvText).map((r) =>
    r.map((cell): RawCell => (cell.length > 0 ? cell : null)),
  );
  return [{ name: 'Sheet1', rows }];
}

function cellToString(cell: RawCell | undefined): string {
  if (cell === null || cell === undefined) return '';
  return String(cell).trim();
}

// ---------------------------------------------------------------------------------------------
// Header detection, Layout A detection, and column mapping (sections 4.2 & 4.3)
// ---------------------------------------------------------------------------------------------

function normHeader(h: RawCell | undefined): string {
  return cellToString(h)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

/**
 * Recognises Layout A Excel inventory export when a header row contains:
 * `Sno`, `Brand Name`, `Quantity Available`, `Expiry Date`, plus `Formulatiopn` or `Formulation`
 * (case/space-insensitive).
 */
export function isLayoutAExcelHeaders(row: readonly RawCell[]): boolean {
  const keys = new Set(row.map(normHeader));
  return (
    keys.has('sno') &&
    keys.has('brandname') &&
    keys.has('quantityavailable') &&
    keys.has('expirydate') &&
    (keys.has('formulatiopn') || keys.has('formulation'))
  );
}

const HEADER_PATTERNS: Readonly<Record<keyof MoveInColumnMap, readonly RegExp[]>> = {
  productName: [
    /^product\s*name$/i,
    /^brand\s*name$/i,
    /^trade\s*name$/i,
    /^item\s*name$/i,
    /^description$/i,
    /^product$/i,
    /^item$/i,
    /^name$/i,
  ],
  genericName: [/^generic\s*name$/i, /^generic$/i, /^inn$/i],
  strength: [/^strength$/i, /^dose$/i, /^concentration$/i],
  formOrType: [
    /^form\s*\/?\s*type$/i,
    /^dosage\s*form$/i,
    /^formulatiop?n$/i,
    /^form$/i,
    /^type$/i,
    /^category$/i,
  ],
  kind: [/^kind$/i, /^product\s*kind$/i],
  sellingUnit: [/^selling\s*unit$/i, /^unit$/i, /^uom$/i, /^pack\s*unit$/i],
  sellPrice: [
    /^sell(?:ing)?\s*price$/i,
    /^retail\s*price$/i,
    /^retail$/i,
    /^unit\s*price$/i,
    /^sp$/i,
    /^price$/i,
  ],
  wholesalePrice: [/^wholesale\s*price$/i, /^wholesale$/i, /^wsp$/i, /^trade\s*price$/i],
  barcode: [/^barcode$/i, /^ean$/i, /^gtin$/i, /^upc$/i],
  shelf: [/^shelf$/i, /^bin$/i, /^location$/i, /^rack$/i],
  batchNo: [/^batch\s*(?:no\.?|number)?$/i, /^lot\s*(?:no\.?|number)?$/i],
  expiryDate: [/^expiry\s*date$/i, /^exp\.?\s*date$/i, /^expiry$/i, /^exp$/i, /^best\s*before$/i],
  quantity: [
    /^quantity\s*available$/i,
    /^quantity$/i,
    /^qty$/i,
    /^on\s*hand$/i,
    /^qoh$/i,
    /^stock$/i,
    /^balance$/i,
  ],
  costPrice: [/^cost\s*price$/i, /^buying\s*price$/i, /^unit\s*cost$/i, /^cost$/i, /^cp$/i],
  supplier: [/^supplier$/i, /^vendor$/i],
};

/** Auto-infers a `MoveInColumnMap` from header cells using the section 4.2 synonyms. */
export function inferMoveInColumnMapping(headers: readonly RawCell[]): MoveInColumnMap {
  const texts = headers.map((h) => cellToString(h));
  const used = new Set<number>();

  const find = (patterns: readonly RegExp[]): number | null => {
    for (const pat of patterns) {
      const idx = texts.findIndex((t, i) => !used.has(i) && pat.test(t));
      if (idx >= 0) {
        used.add(idx);
        return idx;
      }
    }
    return null;
  };

  return {
    productName: find(HEADER_PATTERNS.productName),
    genericName: find(HEADER_PATTERNS.genericName),
    strength: find(HEADER_PATTERNS.strength),
    formOrType: find(HEADER_PATTERNS.formOrType),
    kind: find(HEADER_PATTERNS.kind),
    sellingUnit: find(HEADER_PATTERNS.sellingUnit),
    sellPrice: find(HEADER_PATTERNS.sellPrice),
    wholesalePrice: find(HEADER_PATTERNS.wholesalePrice),
    barcode: find(HEADER_PATTERNS.barcode),
    shelf: find(HEADER_PATTERNS.shelf),
    batchNo: find(HEADER_PATTERNS.batchNo),
    expiryDate: find(HEADER_PATTERNS.expiryDate),
    quantity: find(HEADER_PATTERNS.quantity),
    costPrice: find(HEADER_PATTERNS.costPrice),
    supplier: find(HEADER_PATTERNS.supplier),
  };
}

function countMappedColumns(map: MoveInColumnMap): number {
  let n = 0;
  for (const v of Object.values(map)) {
    if (v !== null) n += 1;
  }
  return n;
}

/** Finds the header row (first row with >= 2 recognised headers within the first 10 rows). */
export function detectHeaderRow(rows: readonly (readonly RawCell[])[]): {
  headerRowIndex: number;
  isLayoutAExcel: boolean;
  mapping: MoveInColumnMap;
} {
  const limit = Math.min(rows.length, 10);
  for (let i = 0; i < limit; i++) {
    const row = rows[i] ?? [];
    if (isLayoutAExcelHeaders(row)) {
      return { headerRowIndex: i, isLayoutAExcel: true, mapping: inferMoveInColumnMapping(row) };
    }
  }
  for (let i = 0; i < limit; i++) {
    const row = rows[i] ?? [];
    const mapping = inferMoveInColumnMapping(row);
    if (countMappedColumns(mapping) >= 2) {
      return { headerRowIndex: i, isLayoutAExcel: false, mapping };
    }
  }
  const first = rows[0] ?? [];
  return { headerRowIndex: 0, isLayoutAExcel: false, mapping: inferMoveInColumnMapping(first) };
}

export type MoveInSpreadsheetInput =
  | { kind: 'xlsx'; data: ArrayBuffer | Uint8Array }
  | { kind: 'csv'; text: string };

/**
 * The sheets of a spreadsheet, read once. Pass them to `inspectMoveInSpreadsheet` and
 * `readMoveInSpreadsheet` (`options.sheets`) so a file is not parsed twice (T27 PERF-8).
 */
export function readMoveInSheets(input: MoveInSpreadsheetInput): RawSheetData[] {
  return input.kind === 'xlsx' ? readXlsxSheetsRaw(input.data) : readCsvSheetsRaw(input.text);
}

/** Inspects a spreadsheet buffer/CSV text for the mapping step preview (first 5 data rows). */
export function inspectMoveInSpreadsheet(
  input: MoveInSpreadsheetInput,
  /** The file's sheets when already read (`readMoveInSheets`). */
  preRead?: readonly RawSheetData[],
): ParsedSpreadsheetPreview {
  const sheets = preRead ?? readMoveInSheets(input);
  const mainSheet = sheets[0] ?? { name: 'Sheet1', rows: [] };
  const detected = detectHeaderRow(mainSheet.rows);
  const headerRow = mainSheet.rows[detected.headerRowIndex] ?? [];
  const dataRows = mainSheet.rows.slice(detected.headerRowIndex + 1);
  const hasSuppliersSheet = sheets.some((s) => s.name.trim().toLowerCase() === 'suppliers');

  return {
    isLayoutAExcel: detected.isLayoutAExcel,
    headerRowIndex: detected.headerRowIndex,
    headers: headerRow.map(cellToString),
    inferredMapping: detected.mapping,
    previewRows: dataRows.slice(0, 5).map((r) => r.map(cellToString)),
    totalDataRows: dataRows.length,
    hasSuppliersSheet,
  };
}

// ---------------------------------------------------------------------------------------------
// Optional "Suppliers" sheet parser (section 4.1)
// ---------------------------------------------------------------------------------------------

function parseSuppliersSheet(sheets: readonly RawSheetData[]): LegacySupplier[] {
  const supSheet = sheets.find((s) => s.name.trim().toLowerCase() === 'suppliers');
  if (!supSheet || supSheet.rows.length < 2) return [];

  const header = supSheet.rows[0] ?? [];
  const idxOf = (patterns: readonly RegExp[]): number =>
    header.findIndex((h) => patterns.some((p) => p.test(cellToString(h))));

  const nameIdx = idxOf([/^name$/i, /^supplier/i]);
  if (nameIdx < 0) return [];
  const phoneIdx = idxOf([/^phone/i, /^tel/i, /^mobile/i]);
  const emailIdx = idxOf([/^email/i]);
  const addrIdx = idxOf([/^address/i, /^location/i]);
  const tinIdx = idxOf([/^tin$/i, /^tax/i]);
  const contactIdx = idxOf([/^contact/i]);

  const suppliers: LegacySupplier[] = [];
  for (let i = 1; i < supSheet.rows.length; i++) {
    const r = supSheet.rows[i] ?? [];
    const name = cleanDisplayText(cellToString(r[nameIdx]));
    if (!name) continue;
    suppliers.push({
      legacyKey: `supplier|${normalizeNameKey(name)}`,
      name,
      phone: phoneIdx >= 0 ? cleanDisplayText(cellToString(r[phoneIdx])) || null : null,
      email: emailIdx >= 0 ? cleanDisplayText(cellToString(r[emailIdx])) || null : null,
      address: addrIdx >= 0 ? cleanDisplayText(cellToString(r[addrIdx])) || null : null,
      contactPerson: contactIdx >= 0 ? cleanDisplayText(cellToString(r[contactIdx])) || null : null,
      tin: tinIdx >= 0 ? cleanDisplayText(cellToString(r[tinIdx])) || null : null,
    });
  }
  return suppliers;
}

// ---------------------------------------------------------------------------------------------
// Main spreadsheet reader -> MoveInBundle
// ---------------------------------------------------------------------------------------------

export interface ReadSpreadsheetOptions {
  fileName: string;
  /** "As of" ISO-8601 UTC timestamp (or omitted -> `null`, prompting owner confirmation). */
  asOf?: string | null;
  fileSha256?: string;
  /** User-edited column mapping (ignored for auto-detected Layout A Excel files). */
  columnMap?: MoveInColumnMap;
  /** The file's sheets when already read (`readMoveInSheets`): the file is not parsed again. */
  sheets?: readonly RawSheetData[];
}

export async function readMoveInSpreadsheet(
  input: { kind: 'xlsx'; data: ArrayBuffer | Uint8Array } | { kind: 'csv'; text: string },
  options: ReadSpreadsheetOptions,
): Promise<MoveInBundle> {
  const bytes =
    input.kind === 'xlsx'
      ? input.data instanceof Uint8Array
        ? input.data
        : new Uint8Array(input.data)
      : new TextEncoder().encode(input.text);
  const fileSha256 = options.fileSha256 ?? (await sha256BytesHex(bytes));
  const asOf = options.asOf ?? null;

  const sheets =
    options.sheets ??
    readMoveInSheets(input.kind === 'xlsx' ? { kind: 'xlsx', data: bytes } : input);
  const mainSheet = sheets[0] ?? { name: 'Sheet1', rows: [] };
  const detected = detectHeaderRow(mainSheet.rows);
  const suppliers = parseSuppliersSheet(sheets);

  if (detected.isLayoutAExcel) {
    return buildLayoutAExcelBundle(
      mainSheet.rows,
      mainSheet.formats,
      detected.headerRowIndex,
      suppliers,
      { fileName: options.fileName, fileSha256, asOf },
    );
  }

  const colMap = options.columnMap ?? detected.mapping;
  return buildGenericSpreadsheetBundle(
    mainSheet.rows,
    mainSheet.formats,
    detected.headerRowIndex,
    colMap,
    suppliers,
    { fileName: options.fileName, fileSha256, asOf },
  );
}

// ---------------------------------------------------------------------------------------------
// Layout A Excel adapter (section 4.3)
// ---------------------------------------------------------------------------------------------

function buildLayoutAExcelBundle(
  rows: readonly (readonly RawCell[])[],
  formats: readonly (readonly (string | null)[])[] | undefined,
  headerRowIndex: number,
  suppliers: LegacySupplier[],
  meta: { fileName: string; fileSha256: string; asOf: string | null },
): MoveInBundle {
  const header = rows[headerRowIndex] ?? [];
  const colByNorm = new Map<string, number>();
  header.forEach((h, i) => {
    const k = normHeader(h);
    if (k && !colByNorm.has(k)) colByNorm.set(k, i);
  });

  const idxSno = colByNorm.get('sno') ?? -1;
  const idxBrand = colByNorm.get('brandname') ?? -1;
  const idxGeneric = colByNorm.get('genericname') ?? -1;
  const idxForm = colByNorm.get('formulatiopn') ?? colByNorm.get('formulation') ?? -1;
  const idxRetail = colByNorm.get('retailprice') ?? -1;
  const idxWholesale = colByNorm.get('wholesaleprice') ?? -1;
  const idxBatch = colByNorm.get('batch') ?? -1;
  const idxCost = colByNorm.get('costprice') ?? -1;
  const idxQtyAvail = colByNorm.get('quantityavailable') ?? -1;
  const idxQtyStocked = colByNorm.get('quantitystocked') ?? -1;
  const idxStockDate = colByNorm.get('stockdate') ?? -1;
  const idxExpiry = colByNorm.get('expirydate') ?? -1;

  interface SnoProductState {
    product: LegacyProduct;
    newestStockDate: string | null;
    seenSellPrices: Set<number | null>;
    seenWholesalePrices: Set<number | null>;
  }

  const productsBySno = new Map<string, SnoProductState>();
  const lots: LegacyLot[] = [];
  const negativeStock: LegacyNegativeStockRecord[] = [];
  const warnings: ParseWarning[] = [];
  let zeroStockRowCount = 0;
  let blankStockRowCount = 0;

  for (let r = headerRowIndex + 1; r < rows.length; r++) {
    const row = rows[r] ?? [];
    const fmtRow = formats?.[r];
    const sno = cleanDisplayText(cellToString(row[idxSno]));
    const brandName = cleanDisplayText(cellToString(row[idxBrand]));
    if (!sno && !brandName) continue;

    const sellParsed = parseSellPriceUgx(idxRetail >= 0 ? row[idxRetail] : null);
    const wsPrice = parseWholesalePriceUgx(idxWholesale >= 0 ? row[idxWholesale] : null);
    const stockDateIso = idxStockDate >= 0 ? parseStockDate(row[idxStockDate]) : null;
    const rawCat = idxForm >= 0 ? cleanDisplayText(cellToString(row[idxForm])) : '';
    const genClean =
      idxGeneric >= 0 ? cleanGenericName(brandName, cellToString(row[idxGeneric])) : null;

    let legacyProductKey: string | null = null;
    if (sno && sno !== '0' && brandName) {
      legacyProductKey = `layout-a|product|${sno}`;
      const existing = productsBySno.get(sno);
      if (!existing) {
        const prod: LegacyProduct = {
          legacyKey: legacyProductKey,
          sno,
          brandName,
          genericName: genClean,
          strength: null,
          rawCategory: rawCat,
          sellingUnit: 'Each',
          sellPriceUgx: sellParsed.priceUgx,
          sellPriceRaw: idxRetail >= 0 ? cellToString(row[idxRetail]) : null,
          sellPriceIssue: sellParsed.issue,
          wholesalePriceUgx: wsPrice,
          wholesalePriceRaw: idxWholesale >= 0 ? cellToString(row[idxWholesale]) : null,
          barcode: null,
          shelf: null,
          lastSoldAt: null,
          qtySold12m: 0,
          hasSalesHistory: false,
          flags: [],
        };
        productsBySno.set(sno, {
          product: prod,
          newestStockDate: stockDateIso,
          seenSellPrices: new Set([sellParsed.priceUgx]),
          seenWholesalePrices: new Set([wsPrice]),
        });
      } else {
        existing.seenSellPrices.add(sellParsed.priceUgx);
        existing.seenWholesalePrices.add(wsPrice);
        const isNewer =
          stockDateIso !== null &&
          (existing.newestStockDate === null || stockDateIso > existing.newestStockDate);
        if (isNewer) {
          existing.newestStockDate = stockDateIso;
          if (sellParsed.priceUgx !== null) {
            existing.product.sellPriceUgx = sellParsed.priceUgx;
            existing.product.sellPriceIssue = null;
          }
          if (wsPrice !== null) {
            existing.product.wholesalePriceUgx = wsPrice;
          }
        }
        if (!existing.product.genericName && genClean) {
          existing.product.genericName = genClean;
        }
        if (!existing.product.rawCategory && rawCat) {
          existing.product.rawCategory = rawCat;
        }
      }
    }

    // Stock quantity (fractional-aware). Blank, zero and unreadable are told apart (review R5-M1).
    const qtyCell = idxQtyAvail >= 0 ? row[idxQtyAvail] : null;
    const parsedQty = parseQuantity(qtyCell);
    if (parsedQty.blank) {
      blankStockRowCount += 1;
      continue;
    }
    if (parsedQty.exact === 0) {
      zeroStockRowCount += 1;
      continue;
    }

    const batchNo = idxBatch >= 0 ? cleanDisplayText(cellToString(row[idxBatch])) || null : null;
    const qtyRaw = cellToString(qtyCell);

    if (parsedQty.exact !== null && parsedQty.exact < 0) {
      negativeStock.push({
        legacyProductKey,
        productName: brandName || `(Unlinked sno ${sno || '0'})`,
        batchNo,
        quantity: parsedQty.value ?? Math.trunc(parsedQty.exact),
      });
      continue;
    }

    // exact > 0 -> active lot; a cell that is not a quantity keeps its row, at 0 until the owner
    // types the quantity in the review (never dropped, never a "zero stock" row).
    if (parsedQty.unreadable) {
      warnings.push(unreadableQuantityWarning(r + 1, 'Quantity Available', qtyRaw));
    }
    const exactQty = parsedQty.exact ?? 0;
    const qtyWhole = Math.floor(exactQty);
    const cost = parseCostUgx(idxCost >= 0 ? row[idxCost] : null);
    const expiryRawCell = idxExpiry >= 0 ? row[idxExpiry] : null;
    const expiryFmt = idxExpiry >= 0 ? fmtRow?.[idxExpiry] : null;
    const expiry = normalizeLegacyExpiry(expiryRawCell, {
      monthOnly: isMonthOnlyExcelFormat(expiryFmt),
    });
    const flags: LegacyLotFlag[] = [];
    if (parsedQty.unitWord) flags.push('quantity_had_unit');

    if (expiry.repaired) flags.push('expiry_repaired');
    if (expiry.isoDate === null) {
      flags.push('expiry_invalid');
      if (
        expiry.reason === 'excel_error' ||
        expiry.reason === 'out_of_range' ||
        expiry.reason === 'time_only'
      ) {
        warnings.push({
          code: `expiry_${expiry.reason}`,
          message: `Row ${String(r + 1)}: invalid expiry cell (${String(expiryRawCell ?? '')}) treated as blank`,
          row: r + 1,
          field: 'Expiry Date',
          raw: String(expiryRawCell ?? ''),
        });
      }
    }

    const parsedStocked = parseQuantity(idxQtyStocked >= 0 ? row[idxQtyStocked] : null);
    if (
      parsedStocked.exact !== null &&
      parsedQty.exact !== null &&
      parsedStocked.exact < parsedQty.exact
    ) {
      flags.push('qty_stocked_less_than_available');
    }

    lots.push({
      legacyProductKey,
      orphanSno: legacyProductKey ? null : sno || '0',
      batchNo,
      expiryDate: expiry.isoDate,
      expiryRaw:
        expiryRawCell !== null && expiryRawCell !== undefined ? String(expiryRawCell) : null,
      expiryRepaired: expiry.repaired,
      expiryRepairNote: expiry.note,
      quantity: qtyWhole,
      exactQuantity: parsedQty.fractional ? exactQty : null,
      fractionalQuantity: parsedQty.fractional,
      ...quantityNote(parsedQty, qtyRaw),
      costPerBaseUnitUgx: cost.costUgx,
      costRawTotalExact: exactQty * cost.exactCost,
      shelf: null,
      supplierName: null,
      flags,
    });
  }

  const products: LegacyProduct[] = [];
  for (const state of productsBySno.values()) {
    const distinctSell = [...state.seenSellPrices].filter((x) => x !== null);
    const distinctWs = [...state.seenWholesalePrices].filter((x) => x !== null);
    if (distinctSell.length > 1 || distinctWs.length > 1) {
      state.product.flags.push('price_differs_between_batches');
    }
    products.push(state.product);
  }

  return {
    source: {
      kind: 'xlsx-layout-a',
      fileName: meta.fileName,
      fileSha256: meta.fileSha256,
      asOf: meta.asOf,
    },
    products,
    lots,
    suppliers,
    warnings,
    negativeStock,
    zeroStockRowCount,
    blankStockRowCount,
    wholesaleCredit12m: [],
  };
}

// ---------------------------------------------------------------------------------------------
// Generic spreadsheet adapter (sections 4.1 & 4.2)
// ---------------------------------------------------------------------------------------------

function buildGenericSpreadsheetBundle(
  rows: readonly (readonly RawCell[])[],
  formats: readonly (readonly (string | null)[])[] | undefined,
  headerRowIndex: number,
  map: MoveInColumnMap,
  sheetSuppliers: LegacySupplier[],
  meta: { fileName: string; fileSha256: string; asOf: string | null },
): MoveInBundle {
  // Key by (normName, normStrength, sellPriceUgx) so rows with the same name & SAME price merge
  // (filling in missing barcode/shelf/generic/category), while rows with DIFFERENT prices stay
  // distinct LegacyProducts so `cleanMoveInBundle` raises `same_name_different_price` / "Name (2)".
  const productsByNamePrice = new Map<string, LegacyProduct>();
  const lots: LegacyLot[] = [];
  const negativeStock: LegacyNegativeStockRecord[] = [];
  const warnings: ParseWarning[] = [];
  const suppliersByKey = new Map<string, LegacySupplier>();
  for (const s of sheetSuppliers) {
    suppliersByKey.set(normalizeNameKey(s.name), s);
  }
  let zeroStockRowCount = 0;
  let blankStockRowCount = 0;

  const getCell = (row: readonly RawCell[], idx: number | null): RawCell =>
    idx !== null && idx >= 0 && idx < row.length ? (row[idx] ?? null) : null;

  // Pass 1: discover distinct valid sell prices per baseKey so:
  // (a) blank-price batch rows inherit the price when a product has exactly one priced variant
  //     (whichever row comes first), and
  // (b) when a product has multiple prices, the lowest price deterministically gets the bare
  //     `baseKey` regardless of row order.
  const validPricesByBaseKey = new Map<string, Set<number>>();
  for (let r = headerRowIndex + 1; r < rows.length; r++) {
    const row = rows[r] ?? [];
    const brandName = cleanDisplayText(cellToString(getCell(row, map.productName)));
    if (!brandName) continue;
    const strength = cleanDisplayText(cellToString(getCell(row, map.strength))) || null;
    const normName = normalizeNameKey(brandName);
    const normStrength = strength ? normalizeNameKey(strength) : '';
    const baseKey = normStrength
      ? `spreadsheet|product|${normName}|${normStrength}`
      : `spreadsheet|product|${normName}`;

    const sellParsed = parseSellPriceUgx(getCell(row, map.sellPrice));
    if (sellParsed.priceUgx !== null) {
      const set = validPricesByBaseKey.get(baseKey);
      if (set) set.add(sellParsed.priceUgx);
      else validPricesByBaseKey.set(baseKey, new Set([sellParsed.priceUgx]));
    }
  }

  const canonicalPriceByBaseKey = new Map<string, number>();
  for (const [bk, priceSet] of validPricesByBaseKey) {
    if (priceSet.size > 0) {
      const minPrice = Math.min(...priceSet);
      canonicalPriceByBaseKey.set(bk, minPrice);
    }
  }

  // Pass 2: build LegacyProducts and LegacyLots
  for (let r = headerRowIndex + 1; r < rows.length; r++) {
    const row = rows[r] ?? [];
    const fmtRow = formats?.[r];
    const brandName = cleanDisplayText(cellToString(getCell(row, map.productName)));
    if (!brandName) continue;

    const strength = cleanDisplayText(cellToString(getCell(row, map.strength))) || null;
    const normName = normalizeNameKey(brandName);
    const normStrength = strength ? normalizeNameKey(strength) : '';
    const baseKey = normStrength
      ? `spreadsheet|product|${normName}|${normStrength}`
      : `spreadsheet|product|${normName}`;

    const sellCell = getCell(row, map.sellPrice);
    const sellParsed = parseSellPriceUgx(sellCell);
    const distinctPrices = validPricesByBaseKey.get(baseKey);

    // If this row's sell price cell is blank AND this product has exactly one valid price
    // elsewhere in the sheet, inherit that price (typical one-row-per-batch spreadsheet).
    let effectivePrice = sellParsed.priceUgx;
    let effectivePriceIssue = sellParsed.issue;
    if (
      effectivePrice === null &&
      sellParsed.issue === 'missing' &&
      distinctPrices &&
      distinctPrices.size === 1
    ) {
      effectivePrice = canonicalPriceByBaseKey.get(baseKey) ?? null;
      effectivePriceIssue = null;
    }

    const priceTag = effectivePrice === null ? 'null' : String(effectivePrice);
    const mapKey = `${baseKey}|${priceTag}`;
    const existingProd = productsByNamePrice.get(mapKey);

    const wsPrice = parseWholesalePriceUgx(getCell(row, map.wholesalePrice));
    const rawCat = cleanDisplayText(cellToString(getCell(row, map.formOrType)));
    const rawKind = cleanDisplayText(cellToString(getCell(row, map.kind))) || null;
    const sellingUnit = cleanDisplayText(cellToString(getCell(row, map.sellingUnit))) || 'Each';
    const barcode = cleanDisplayText(cellToString(getCell(row, map.barcode))) || null;
    const shelf = cleanDisplayText(cellToString(getCell(row, map.shelf))) || null;
    const genericName = cleanGenericName(brandName, cellToString(getCell(row, map.genericName)));
    const supplierName = cleanDisplayText(cellToString(getCell(row, map.supplier))) || null;

    if (supplierName) {
      const sk = normalizeNameKey(supplierName);
      if (sk && !suppliersByKey.has(sk)) {
        suppliersByKey.set(sk, {
          legacyKey: `supplier|${sk}`,
          name: supplierName,
          phone: null,
          email: null,
          address: null,
          contactPerson: null,
          tin: null,
        });
      }
    }

    let legacyKey: string;
    if (!existingProd) {
      const canonicalPrice = canonicalPriceByBaseKey.get(baseKey);
      const isCanonicalVariant =
        canonicalPrice === undefined ? effectivePrice === null : effectivePrice === canonicalPrice;
      legacyKey = isCanonicalVariant ? baseKey : `${baseKey}|price|${priceTag}`;
      productsByNamePrice.set(mapKey, {
        legacyKey,
        sno: null,
        brandName,
        genericName,
        strength,
        rawCategory: rawCat,
        rawKind,
        sellingUnit,
        sellPriceUgx: effectivePrice,
        sellPriceRaw: cellToString(sellCell) || null,
        sellPriceIssue: effectivePriceIssue,
        wholesalePriceUgx: wsPrice,
        wholesalePriceRaw: cellToString(getCell(row, map.wholesalePrice)) || null,
        barcode,
        shelf,
        lastSoldAt: null,
        qtySold12m: 0,
        hasSalesHistory: false,
        flags: [],
      });
    } else {
      legacyKey = existingProd.legacyKey;
      // Preserve metadata from subsequent rows of the same product+price instead of dropping it
      if (!existingProd.barcode && barcode) existingProd.barcode = barcode;
      if (!existingProd.genericName && genericName) existingProd.genericName = genericName;
      if (!existingProd.rawCategory && rawCat) existingProd.rawCategory = rawCat;
      if (!existingProd.rawKind && rawKind) existingProd.rawKind = rawKind;
      if (!existingProd.shelf && shelf) existingProd.shelf = shelf;
      if (existingProd.wholesalePriceUgx === null && wsPrice !== null) {
        existingProd.wholesalePriceUgx = wsPrice;
      }
    }

    const qtyCell = getCell(row, map.quantity);
    const parsedQty = parseQuantity(qtyCell);
    if (parsedQty.blank) {
      // A product row with no stock. Counted (when the file has a quantity column), never mixed
      // with real zeros or with cells that could not be read.
      if (map.quantity !== null) blankStockRowCount += 1;
      continue;
    }
    if (parsedQty.exact === 0) {
      zeroStockRowCount += 1;
      continue;
    }

    const batchNo = cleanDisplayText(cellToString(getCell(row, map.batchNo))) || null;
    const qtyRaw = cellToString(qtyCell);

    if (parsedQty.exact !== null && parsedQty.exact < 0) {
      negativeStock.push({
        legacyProductKey: legacyKey,
        productName: brandName,
        batchNo,
        quantity: parsedQty.value ?? Math.trunc(parsedQty.exact),
      });
      continue;
    }

    // A cell that is not a quantity ("1O", "#VALUE!") keeps its row, at 0 until the owner types
    // the quantity in the review (review R5-M1): stock is never lost without a word.
    if (parsedQty.unreadable) warnings.push(unreadableQuantityWarning(r + 1, 'Quantity', qtyRaw));
    const exactQty = parsedQty.exact ?? 0;
    const qtyWhole = Math.floor(exactQty);
    const cost = parseCostUgx(getCell(row, map.costPrice));
    const expiryCell = getCell(row, map.expiryDate);
    const expiryFmt = map.expiryDate !== null ? fmtRow?.[map.expiryDate] : null;
    const expiry = normalizeLegacyExpiry(expiryCell, {
      monthOnly: isMonthOnlyExcelFormat(expiryFmt),
    });
    const flags: LegacyLotFlag[] = [];
    if (parsedQty.unitWord) flags.push('quantity_had_unit');
    if (expiry.repaired) flags.push('expiry_repaired');
    if (expiry.isoDate === null) {
      flags.push('expiry_invalid');
      if (
        expiry.reason === 'excel_error' ||
        expiry.reason === 'out_of_range' ||
        expiry.reason === 'time_only'
      ) {
        warnings.push({
          code: `expiry_${expiry.reason}`,
          message: `Row ${String(r + 1)}: invalid expiry cell (${String(expiryCell ?? '')}) treated as blank`,
          row: r + 1,
          field: 'Expiry',
          raw: String(expiryCell ?? ''),
        });
      }
    }

    lots.push({
      legacyProductKey: legacyKey,
      orphanSno: null,
      batchNo,
      expiryDate: expiry.isoDate,
      expiryRaw: expiryCell !== null && expiryCell !== undefined ? String(expiryCell) : null,
      expiryRepaired: expiry.repaired,
      expiryRepairNote: expiry.note,
      quantity: qtyWhole,
      exactQuantity: parsedQty.fractional ? exactQty : null,
      fractionalQuantity: parsedQty.fractional,
      ...quantityNote(parsedQty, qtyRaw),
      costPerBaseUnitUgx: cost.costUgx,
      costRawTotalExact: exactQty * cost.exactCost,
      shelf,
      supplierName,
      flags,
    });
  }

  return {
    source: {
      kind: 'spreadsheet',
      fileName: meta.fileName,
      fileSha256: meta.fileSha256,
      asOf: meta.asOf,
    },
    products: [...productsByNamePrice.values()],
    lots,
    suppliers: [...suppliersByKey.values()],
    warnings,
    negativeStock,
    zeroStockRowCount,
    blankStockRowCount,
    wholesaleCredit12m: [],
  };
}

// ---------------------------------------------------------------------------------------------
// Move-in spreadsheet template generator (section 4.1)
// ---------------------------------------------------------------------------------------------

export const MOVE_IN_TEMPLATE_HEADERS = [
  'Product name',
  'Generic name',
  'Strength',
  'Form / type',
  'Kind',
  'Selling unit',
  'Sell price',
  'Wholesale price',
  'Barcode',
  'Shelf',
  'Batch number',
  'Expiry',
  'Quantity',
  'Cost price',
  'Supplier',
] as const;

export const MOVE_IN_SUPPLIERS_HEADERS = ['Name', 'Phone', 'Email', 'Address', 'TIN'] as const;

/**
 * Generates the documented `Move-in template.xlsx` workbook in code (never committed as binary).
 */
export function generateMoveInTemplateXlsx(): Uint8Array {
  const wb = XLSX.utils.book_new();

  const productsSheetData = [
    [...MOVE_IN_TEMPLATE_HEADERS],
    [
      'Zentamol 500mg Tablets',
      'Paracetamol',
      '500mg',
      'Tablet',
      'Medicine',
      'Strip',
      3000,
      2500,
      '6001234567890',
      'A1',
      'ZM-2026-01',
      '2028-06-30',
      45,
      1800,
      'Savannah Pharma Distributors',
    ],
    [
      'MediGauze Sterile Bandage 10cm',
      '',
      '',
      'Supplies',
      'Medical device or consumable',
      'Roll',
      2500,
      '',
      '',
      'B3',
      'MG-991',
      '',
      30,
      1400,
      'Savannah Pharma Distributors',
    ],
  ];

  const suppliersSheetData = [
    [...MOVE_IN_SUPPLIERS_HEADERS],
    [
      'Savannah Pharma Distributors',
      'SYN-PHONE-001',
      'orders@savannah-pharma.example',
      'Plot 12 Industrial Area, Kampala',
      '1000000001',
    ],
  ];

  const wsProducts = XLSX.utils.aoa_to_sheet(productsSheetData);
  wsProducts['!cols'] = [
    { wch: 28 },
    { wch: 18 },
    { wch: 12 },
    { wch: 14 },
    { wch: 24 },
    { wch: 12 },
    { wch: 12 },
    { wch: 14 },
    { wch: 16 },
    { wch: 10 },
    { wch: 14 },
    { wch: 14 },
    { wch: 10 },
    { wch: 12 },
    { wch: 24 },
  ];
  XLSX.utils.book_append_sheet(wb, wsProducts, 'Products and stock');

  const wsSuppliers = XLSX.utils.aoa_to_sheet(suppliersSheetData);
  wsSuppliers['!cols'] = [{ wch: 28 }, { wch: 16 }, { wch: 28 }, { wch: 30 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, wsSuppliers, 'Suppliers');

  const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer | Uint8Array;
  return out instanceof Uint8Array ? out : new Uint8Array(out);
}
