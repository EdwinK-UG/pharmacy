import type { CellFieldName, ExtractionTier } from '@dawa/ingest';

export type CellConfidence = 'high' | 'uncertain' | 'missing';

export interface ReaderInvoiceLine {
  id: string;
  lineNo: number;
  description: string;
  packText: string | null;
  packBaseQty: number | null;
  /** The pack size was read from the product name because the invoice's pack cell was empty. */
  packFromName?: boolean;
  batchNo: string | null;
  /** YYYY-MM or YYYY-MM-DD (or null if missing). */
  expiryDate: string | null;
  qty: number | null;
  unitCostUgx: number | null;
  lineTotalUgx: number | null;
  freeQty: number | null;
  discountUgx: number | null;
  taxUgx: number | null;
  /** Matched product code in the pharmacy's own system (null if unmatched). */
  productCode: string | null;
  /** Matched product display name from the pharmacy's uploaded list. */
  matchedProductName: string | null;
  /** Pack base quantity from the matched product (if known). */
  matchedPackBaseQty: number | null;
  /** Whether this line is a non-medicine sundry (batch/expiry not required). */
  isNonMedicine: boolean;
  /** Amber/uncertain cells that must be reviewed before export. */
  uncertainFields: CellFieldName[];
  /** Fields the user has explicitly checked/confirmed. */
  checkedFields: CellFieldName[];
  /** Per-line confirmation tick required before export. */
  confirmed: boolean;
}

export interface ReaderInvoice {
  id: string;
  supplierName: string;
  invoiceNo: string;
  /** YYYY-MM-DD */
  invoiceDate: string;
  /** Optional invoice total printed at the bottom of the invoice (UGX integer). */
  invoiceTotalUgx: number | null;
  notes: string[];
  sourceTier: ExtractionTier;
  /** 'cloud' | 'offline' */
  readWith: 'cloud' | 'offline';
  lines: ReaderInvoiceLine[];
}

export interface ClientProduct {
  /** Pharmacy's own product code (primary key). */
  productCode: string;
  name: string;
  genericName: string | null;
  strength: string | null;
  dosageForm: string | null;
  packBaseQty: number | null;
  barcodes: string[];
}

export interface LearnedAlias {
  /** Key: `${supplierKey}::${normalizedDescription}` */
  id: string;
  supplierKey: string;
  normalizedDescription: string;
  productCode: string;
  updatedAt: string;
}

export type ColumnSource =
  | 'supplierName'
  | 'invoiceNo'
  | 'invoiceDate'
  | 'lineNo'
  | 'productCode'
  | 'description'
  | 'packText'
  | 'qty'
  | 'qtyInBaseUnits'
  | 'unitCostUgx'
  | 'unitCostPerBaseUnit'
  | 'lineTotalUgx'
  | 'batchNo'
  | 'expiryDate'
  | 'freeQty'
  | 'discountUgx'
  | 'taxUgx'
  | 'constant';

export type DateFormatPattern =
  | 'YYYY-MM-DD'
  | 'DD/MM/YYYY'
  | 'MM/DD/YYYY'
  | 'DD-MM-YYYY'
  | 'DD-MMM-YY'
  | 'MM/YYYY'
  | 'YYYY-MM';

export interface ExportColumnSpec {
  header: string;
  source: ColumnSource;
  /** Used only when source === 'constant'. */
  constant?: string;
}

export interface ExportProfile {
  id: string;
  name: string;
  builtIn?: boolean;
  format: 'csv' | 'xlsx';
  layout: 'flat' | 'header-block';
  delimiter: ',' | ';' | '\t';
  encoding: 'utf-8' | 'utf-8-bom' | 'windows-1252';
  lineEnding: 'crlf' | 'lf';
  includeHeaderRow: boolean;
  quoteRule: 'as-needed' | 'always';
  dateFormat: DateFormatPattern;
  expiryFormat: DateFormatPattern;
  monthOnlyExpiryDay: 'first' | 'last';
  /** Plain integer UGX by default; true adds thousands commas (e.g. 12,500). */
  moneyThousandsSeparator: boolean;
  /** For XLSX: write dates as formatted text strings (default) or Excel serial dates. */
  xlsxDateMode: 'text' | 'serial';
  unmatchedLines: 'block' | 'blank-code' | 'omit';
  columns: ExportColumnSpec[];
}

export interface ExportHistoryEntry {
  id: string;
  /** Normalised duplicate key: supplier + invoiceNo + invoiceDate */
  fingerprint: string;
  supplierName: string;
  invoiceNo: string;
  invoiceDate: string;
  profileName: string;
  filename: string;
  lineCount: number;
  exportedAt: string;
}

export interface MonthlyUsageCounter {
  /** YYYY-MM in Africa/Kampala */
  month: string;
  cloudReads: number;
  offlineReads: number;
  exports: number;
}

export interface ProductListColumnMapping {
  headerFingerprint: string;
  productCodeCol: number;
  nameCol: number;
  genericNameCol: number | null;
  strengthCol: number | null;
  dosageFormCol: number | null;
  packBaseQtyCol: number | null;
  barcodeCol: number | null;
}

/**
 * Saves an exported file another way than a browser download (DawaTill's desktop app writes it to
 * its Downloads folder). `savedTo` is where it went on this computer, or null if not known; `note`
 * is a line to show (for example why a fallback download was used).
 */
export type SaveExportFile = (
  bytes: Uint8Array,
  filename: string,
  mime: string,
) => Promise<{ savedTo: string | null; note?: string }>;
