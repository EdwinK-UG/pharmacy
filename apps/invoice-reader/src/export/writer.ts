import { divRoundHalfUpUgx, ugx } from '@dawa/core';
import writeExcelFile from 'write-excel-file/universal';
import type {
  DateFormatPattern,
  ExportColumnSpec,
  ExportProfile,
  ReaderInvoice,
  ReaderInvoiceLine,
} from '../model/types.js';

const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

/** Last calendar day of a 1-based month (handles leap years). */
export function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Parses YYYY-MM-DD or YYYY-MM into { year, month, day }.
 * For YYYY-MM, `monthOnlyDay` picks 'first' (01) or 'last' (28/29/30/31).
 */
export function parseIsoDateParts(
  raw: string | null,
  monthOnlyDay: 'first' | 'last',
): { year: number; month: number; day: number } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const full = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (full) {
    const year = Number(full[1]);
    const month = Number(full[2]);
    const day = Number(full[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return { year, month, day };
  }
  const ym = /^(\d{4})-(\d{2})$/.exec(trimmed);
  if (ym) {
    const year = Number(ym[1]);
    const month = Number(ym[2]);
    if (month < 1 || month > 12) return null;
    const day = monthOnlyDay === 'first' ? 1 : lastDayOfMonth(year, month);
    return { year, month, day };
  }
  return null;
}

export function formatDateValue(
  raw: string | null,
  pattern: DateFormatPattern,
  monthOnlyDay: 'first' | 'last',
): string {
  const parts = parseIsoDateParts(raw, monthOnlyDay);
  if (!parts) return raw?.trim() ?? '';
  const yyyy = String(parts.year).padStart(4, '0');
  const yy = yyyy.slice(-2);
  const mm = String(parts.month).padStart(2, '0');
  const dd = String(parts.day).padStart(2, '0');
  const mmm = MONTHS_SHORT[parts.month - 1] ?? mm;

  switch (pattern) {
    case 'YYYY-MM-DD':
      return `${yyyy}-${mm}-${dd}`;
    case 'DD/MM/YYYY':
      return `${dd}/${mm}/${yyyy}`;
    case 'MM/DD/YYYY':
      return `${mm}/${dd}/${yyyy}`;
    case 'DD-MM-YYYY':
      return `${dd}-${mm}-${yyyy}`;
    case 'DD-MMM-YY':
      return `${dd}-${mmm}-${yy}`;
    case 'MM/YYYY':
      return `${mm}/${yyyy}`;
    case 'YYYY-MM':
      return `${yyyy}-${mm}`;
  }
}

/**
 * Neutralise spreadsheet formula injection on text cells (ADR-036 §9).
 * Numbers are NEVER prefixed (negative numbers stay numeric).
 */
export function neutraliseFormula(text: string): string {
  if (text.length === 0) return text;
  const first = text[0];
  if (
    first === '=' ||
    first === '+' ||
    first === '-' ||
    first === '@' ||
    first === '\t' ||
    first === '\r'
  ) {
    return `'${text}`;
  }
  return text;
}

function formatMoney(amount: number | null, thousandsSeparator: boolean): string {
  if (amount === null || !Number.isFinite(amount)) return '';
  const rounded = Math.round(amount);
  if (!thousandsSeparator) return String(rounded);
  return rounded.toLocaleString('en-US', { maximumFractionDigits: 0 });
}

export function effectivePackBaseQty(line: ReaderInvoiceLine): number | null {
  if (line.matchedPackBaseQty !== null && line.matchedPackBaseQty > 0) {
    return line.matchedPackBaseQty;
  }
  if (line.packBaseQty !== null && line.packBaseQty > 0) {
    return line.packBaseQty;
  }
  return null;
}

/** True when the export profile contains any base-unit column that requires a known pack size. */
export function usesBaseUnitColumns(profile: ExportProfile): boolean {
  return profile.columns.some(
    (c) => c.source === 'qtyInBaseUnits' || c.source === 'unitCostPerBaseUnit',
  );
}

/**
 * Returns exportable lines that are missing a pack size when the profile asks for
 * `qtyInBaseUnits` or `unitCostPerBaseUnit`. Export is blocked until every such line has a pack size.
 */
export function findMissingPackSizeLines(
  invoice: ReaderInvoice,
  profile: ExportProfile,
): ReaderInvoiceLine[] {
  if (!usesBaseUnitColumns(profile)) return [];
  const candidateLines =
    profile.unmatchedLines === 'omit'
      ? invoice.lines.filter((l) => Boolean(l.productCode && l.productCode.trim() !== ''))
      : invoice.lines;
  return candidateLines.filter((l) => effectivePackBaseQty(l) === null);
}

export interface EvaluatedCell {
  rawText: string;
  numericValue: number | null;
  dateValue: Date | null;
  isNumeric: boolean;
  isMoney: boolean;
  isDate: boolean;
}

function evaluateCell(
  invoice: ReaderInvoice,
  line: ReaderInvoiceLine,
  spec: ExportColumnSpec,
  profile: ExportProfile,
): EvaluatedCell {
  const textCell = (val: string | null | undefined): EvaluatedCell => ({
    rawText: val ?? '',
    numericValue: null,
    dateValue: null,
    isNumeric: false,
    isMoney: false,
    isDate: false,
  });

  const numCell = (val: number | null, money = false): EvaluatedCell => {
    const clean = val !== null && Number.isFinite(val) ? Math.round(val) : null;
    return {
      rawText:
        clean === null
          ? ''
          : money
            ? formatMoney(clean, profile.moneyThousandsSeparator)
            : String(clean),
      numericValue: clean,
      dateValue: null,
      isNumeric: true,
      isMoney: money,
      isDate: false,
    };
  };

  const dateCell = (raw: string | null, pattern: DateFormatPattern): EvaluatedCell => {
    const formatted = formatDateValue(raw, pattern, profile.monthOnlyExpiryDay);
    const parts = parseIsoDateParts(raw, profile.monthOnlyExpiryDay);
    return {
      rawText: formatted,
      numericValue: null,
      dateValue: parts ? new Date(Date.UTC(parts.year, parts.month - 1, parts.day)) : null,
      isNumeric: false,
      isMoney: false,
      isDate: true,
    };
  };

  switch (spec.source) {
    case 'supplierName':
      return textCell(invoice.supplierName);
    case 'invoiceNo':
      return textCell(invoice.invoiceNo);
    case 'invoiceDate':
      return dateCell(invoice.invoiceDate, profile.dateFormat);
    case 'lineNo':
      return numCell(line.lineNo);
    case 'productCode':
      return textCell(line.productCode ?? '');
    case 'description':
      return textCell(line.description);
    case 'packText':
      return textCell(line.packText ?? '');
    case 'qty':
      return numCell(line.qty);
    case 'qtyInBaseUnits': {
      // Never silently fall back to per-pack qty when pack size is unknown.
      const pack = effectivePackBaseQty(line);
      if (line.qty === null || pack === null) return numCell(null);
      return numCell(line.qty * pack);
    }
    case 'unitCostUgx':
      return numCell(line.unitCostUgx, true);
    case 'unitCostPerBaseUnit': {
      // Never silently fall back to per-pack unit cost when pack size is unknown.
      const pack = effectivePackBaseQty(line);
      if (line.unitCostUgx === null || pack === null) return numCell(null, true);
      if (pack === 1) return numCell(line.unitCostUgx, true);
      const perBase = divRoundHalfUpUgx(ugx(Math.round(line.unitCostUgx)), pack);
      return numCell(perBase as number, true);
    }
    case 'lineTotalUgx':
      return numCell(line.lineTotalUgx, true);
    case 'batchNo':
      return textCell(line.batchNo ?? '');
    case 'expiryDate':
      return dateCell(line.expiryDate, profile.expiryFormat);
    case 'freeQty':
      return numCell(line.freeQty);
    case 'discountUgx':
      return numCell(line.discountUgx, true);
    case 'taxUgx':
      return numCell(line.taxUgx, true);
    case 'constant':
      return textCell(spec.constant ?? '');
  }
}

export class ExportBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExportBlockedError';
  }
}

/**
 * Selects lines for export, enforcing both `profile.unmatchedLines` and the requirement
 * that every exported line has a known pack size when base-unit columns are present.
 */
export function selectLinesForExport(
  invoice: ReaderInvoice,
  profile: ExportProfile,
): ReaderInvoiceLine[] {
  const unmatched = invoice.lines.filter((l) => !l.productCode || l.productCode.trim() === '');
  if (profile.unmatchedLines === 'block' && unmatched.length > 0) {
    throw new ExportBlockedError(
      `${unmatched.length} line${unmatched.length === 1 ? '' : 's'} still need a product code before exporting with "${profile.name}".`,
    );
  }
  const selected =
    profile.unmatchedLines === 'omit'
      ? invoice.lines.filter((l) => Boolean(l.productCode && l.productCode.trim() !== ''))
      : [...invoice.lines];

  if (usesBaseUnitColumns(profile)) {
    const missingPack = selected.filter((l) => effectivePackBaseQty(l) === null);
    if (missingPack.length > 0) {
      const nums = missingPack.map((l) => l.lineNo).join(', ');
      throw new ExportBlockedError(
        `Set a pack size on line${missingPack.length === 1 ? '' : 's'} ${nums} before exporting base-unit columns with "${profile.name}".`,
      );
    }
  }

  return selected;
}

function escapeCsvField(
  raw: string,
  delimiter: ',' | ';' | '\t',
  quoteRule: 'as-needed' | 'always',
  neutraliseText: boolean,
): string {
  const value = neutraliseText ? neutraliseFormula(raw) : raw;
  const needsQuotes =
    quoteRule === 'always' ||
    value.includes(delimiter) ||
    value.includes('"') ||
    value.includes('\n') ||
    value.includes('\r');
  if (!needsQuotes) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

/** Windows-1252 (CP1252) mapping for Unicode code points in 0x80..0x9F range. */
const CP1252_EXTRA = new Map<number, number>([
  [0x20ac, 0x80], // €
  [0x201a, 0x82], // ‚
  [0x0192, 0x83], // ƒ
  [0x201e, 0x84], // „
  [0x2026, 0x85], // …
  [0x2020, 0x86], // †
  [0x2021, 0x87], // ‡
  [0x02c6, 0x88], // ˆ
  [0x2030, 0x89], // ‰
  [0x0160, 0x8a], // Š
  [0x2039, 0x8b], // ‹
  [0x0152, 0x8c], // Œ
  [0x017d, 0x8e], // Ž
  [0x2018, 0x91], // ‘
  [0x2019, 0x92], // ’
  [0x201c, 0x93], // “
  [0x201d, 0x94], // ”
  [0x2022, 0x95], // •
  [0x2013, 0x96], // –
  [0x2014, 0x97], // —
  [0x02dc, 0x98], // ˜
  [0x2122, 0x99], // ™
  [0x0161, 0x9a], // š
  [0x203a, 0x9b], // ›
  [0x0153, 0x9c], // œ
  [0x017e, 0x9e], // ž
  [0x0178, 0x9f], // Ÿ
]);

export function isWindows1252Representable(ch: string): boolean {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return true;
  if (cp <= 0x7f || (cp >= 0xa0 && cp <= 0xff)) return true;
  return CP1252_EXTRA.has(cp);
}

function unconvertibleWindows1252Chars(text: string): string[] {
  const bad = new Set<string>();
  for (const ch of text) {
    if (!isWindows1252Representable(ch)) bad.add(ch);
  }
  return [...bad];
}

export interface Windows1252Issue {
  /** 0 for the invoice header, or the 1-based line number. */
  lineNo: number;
  column: string;
  chars: string[];
}

/**
 * Finds every character that cannot be represented in Windows-1252 (and would be written as `?`).
 * Returns an empty array for non-Windows-1252 profiles or XLSX profiles.
 */
export function findWindows1252Issues(
  invoice: ReaderInvoice,
  profile: ExportProfile,
): Windows1252Issue[] {
  if (profile.format !== 'csv' || profile.encoding !== 'windows-1252') return [];
  const issues: Windows1252Issue[] = [];

  if (profile.layout === 'header-block') {
    for (const [label, value] of [
      ['Supplier', invoice.supplierName],
      ['Invoice No', invoice.invoiceNo],
    ] as const) {
      const chars = unconvertibleWindows1252Chars(value);
      if (chars.length > 0) issues.push({ lineNo: 0, column: label, chars });
    }
  }

  if (profile.includeHeaderRow) {
    for (const col of profile.columns) {
      const chars = unconvertibleWindows1252Chars(col.header);
      if (chars.length > 0) issues.push({ lineNo: 0, column: `Header "${col.header}"`, chars });
    }
  }

  const lines =
    profile.unmatchedLines === 'omit'
      ? invoice.lines.filter((l) => Boolean(l.productCode && l.productCode.trim() !== ''))
      : invoice.lines;

  for (const line of lines) {
    for (const spec of profile.columns) {
      const cell = evaluateCell(invoice, line, spec, profile);
      const chars = unconvertibleWindows1252Chars(cell.rawText);
      if (chars.length > 0) {
        issues.push({ lineNo: line.lineNo, column: spec.header, chars });
      }
    }
  }

  return issues;
}

export function encodeTextBytes(
  text: string,
  encoding: 'utf-8' | 'utf-8-bom' | 'windows-1252',
): Uint8Array {
  if (encoding === 'utf-8') {
    return new TextEncoder().encode(text);
  }
  if (encoding === 'utf-8-bom') {
    const body = new TextEncoder().encode(text);
    const out = new Uint8Array(3 + body.length);
    out[0] = 0xef;
    out[1] = 0xbb;
    out[2] = 0xbf;
    out.set(body, 3);
    return out;
  }
  // windows-1252
  const bytes: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0x3f;
    if (cp <= 0x7f || (cp >= 0xa0 && cp <= 0xff)) {
      bytes.push(cp);
    } else {
      bytes.push(CP1252_EXTRA.get(cp) ?? 0x3f);
    }
  }
  return new Uint8Array(bytes);
}

/** Builds the CSV string (before byte encoding) for preview and export. */
export function buildCsvText(invoice: ReaderInvoice, profile: ExportProfile): string {
  const lines = selectLinesForExport(invoice, profile);
  const eol = profile.lineEnding === 'crlf' ? '\r\n' : '\n';
  const rows: string[] = [];

  if (profile.layout === 'header-block') {
    const headerBlockRows: Array<[string, string]> = [
      ['Supplier', invoice.supplierName],
      ['Invoice No', invoice.invoiceNo],
      [
        'Invoice Date',
        formatDateValue(invoice.invoiceDate, profile.dateFormat, profile.monthOnlyExpiryDay),
      ],
    ];
    for (const [k, v] of headerBlockRows) {
      rows.push(
        [
          escapeCsvField(k, profile.delimiter, profile.quoteRule, false),
          escapeCsvField(v, profile.delimiter, profile.quoteRule, true),
        ].join(profile.delimiter),
      );
    }
    rows.push('');
  }

  if (profile.includeHeaderRow) {
    rows.push(
      profile.columns
        .map((c) => escapeCsvField(c.header, profile.delimiter, profile.quoteRule, true))
        .join(profile.delimiter),
    );
  }

  for (const line of lines) {
    const row = profile.columns.map((spec) => {
      const cell = evaluateCell(invoice, line, spec, profile);
      return escapeCsvField(cell.rawText, profile.delimiter, profile.quoteRule, !cell.isNumeric);
    });
    rows.push(row.join(profile.delimiter));
  }

  return rows.join(eol) + eol;
}

export function buildCsvBytes(invoice: ReaderInvoice, profile: ExportProfile): Uint8Array {
  const text = buildCsvText(invoice, profile);
  return encodeTextBytes(text, profile.encoding);
}

/** Preview rows (header + up to `maxRows` data rows) for the Custom column mapper screen. */
export function buildPreviewRows(
  invoice: ReaderInvoice,
  profile: ExportProfile,
  maxRows = 3,
): { headers: string[]; rows: string[][] } {
  const lines =
    profile.unmatchedLines === 'omit'
      ? invoice.lines.filter((l) => Boolean(l.productCode && l.productCode.trim() !== ''))
      : invoice.lines;
  const headers = profile.columns.map((c) => c.header);
  const rows = lines.slice(0, maxRows).map((line) =>
    profile.columns.map((spec) => {
      const cell = evaluateCell(invoice, line, spec, profile);
      return cell.isNumeric ? cell.rawText : neutraliseFormula(cell.rawText);
    }),
  );
  return { headers, rows };
}

type XlsxCell = Record<string, unknown>;

/** Builds an offline `.xlsx` workbook (single sheet, never `.xls`). */
export async function buildXlsxBytes(
  invoice: ReaderInvoice,
  profile: ExportProfile,
): Promise<Uint8Array> {
  const lines = selectLinesForExport(invoice, profile);
  const rows: XlsxCell[][] = [];

  if (profile.layout === 'header-block') {
    rows.push([
      { value: 'Supplier', fontWeight: 'bold' },
      { value: neutraliseFormula(invoice.supplierName) },
    ]);
    rows.push([
      { value: 'Invoice No', fontWeight: 'bold' },
      { value: neutraliseFormula(invoice.invoiceNo) },
    ]);
    rows.push([
      { value: 'Invoice Date', fontWeight: 'bold' },
      {
        value: formatDateValue(invoice.invoiceDate, profile.dateFormat, profile.monthOnlyExpiryDay),
      },
    ]);
    rows.push([]);
  }

  if (profile.includeHeaderRow) {
    rows.push(
      profile.columns.map((c) => ({
        value: neutraliseFormula(c.header),
        fontWeight: 'bold',
      })),
    );
  }

  for (const line of lines) {
    rows.push(
      profile.columns.map((spec): XlsxCell => {
        const cell = evaluateCell(invoice, line, spec, profile);
        if (cell.isNumeric) {
          if (cell.numericValue === null) return { value: '' };
          return {
            value: cell.numericValue,
            type: Number,
            format: cell.isMoney && profile.moneyThousandsSeparator ? '#,##0' : '0',
          };
        }
        if (cell.isDate && profile.xlsxDateMode === 'serial' && cell.dateValue) {
          return {
            value: cell.dateValue,
            type: Date,
            format: 'yyyy-mm-dd',
          };
        }
        return { value: neutraliseFormula(cell.rawText) };
      }),
    );
  }

  const blob = await writeExcelFile(
    rows as unknown as Parameters<typeof writeExcelFile>[0],
    {
      sheet: 'Invoice',
      columns: profile.columns.map((c) => ({ width: Math.max(14, c.header.length + 4) })),
    } as Parameters<typeof writeExcelFile>[1],
  ).toBlob();

  return new Uint8Array(await blob.arrayBuffer());
}
