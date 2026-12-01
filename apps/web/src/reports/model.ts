/**
 * What every report becomes before it is shown or exported: a title, a few lines of context and
 * one or more tables. The screen, the Excel file and the PDF are all drawn from this one model, so
 * they can never disagree. Values stay raw (integer UGX, integer base units, ISO dates, basis
 * points); only `formatCell` turns them into text, and only for display and the PDF. The Excel
 * file stores the raw integers and gives them a number format.
 */
export type ColumnKind =
  | 'text'
  | 'ugx'
  | 'int'
  /** Basis points of a ratio, shown as a percentage. */
  | 'pct'
  /** ISO `YYYY-MM-DD`, shown dd/mm/yyyy. */
  | 'day'
  /** `YYYY-MM`, shown MM/YYYY. */
  | 'month';

export interface ReportColumn {
  header: string;
  kind: ColumnKind;
  /** Relative width, for the PDF and Excel. Default 1. */
  weight?: number;
}

export type ReportCell = string | number | null;

export interface ReportTable {
  heading?: string;
  columns: ReportColumn[];
  rows: ReportCell[][];
  /** A bold last row (totals). */
  totals?: ReportCell[];
  /** Shown under the table. */
  note?: string;
}

export type ReportKind =
  | 'day-close'
  | 'sales'
  | 'stock-valuation'
  | 'expiry-risk'
  | 'movers'
  | 'receivables'
  | 'supplier-prices'
  | 'expiry-losses'
  | 'negative-stock';

export interface ReportDocument {
  kind: ReportKind;
  title: string;
  /** Period and filters, e.g. `26/11/2026 to 27/11/2026 · by category`. */
  subtitle: string;
  /** Plain-language caveats (hidden costs, rows cut off, how a figure is worked out). */
  notes: string[];
  tables: ReportTable[];
}

export interface ExportIdentity {
  tradingName: string;
  legalName: string;
  address: string;
  /** Printed only when set (PLAN §3.1 principle 6). */
  tin: string | null;
}
