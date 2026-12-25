/** `T3_CLOUD`: read by the DawaTill cloud reader (ADR-022). */
export type ExtractionTier = 'T0_CSV' | 'T0_XLSX' | 'T0_PDF' | 'T1_OCR' | 'T3_CLOUD' | 'MANUAL';

export type CellFieldName =
  | 'description'
  | 'pack'
  | 'batchNo'
  | 'expiryDate'
  | 'invoicedQty'
  | 'freeQty'
  | 'unitCostUgx'
  | 'lineTotalUgx'
  | 'gtin';

export interface CellConfidence {
  lineIndex: number;
  field: CellFieldName;
  confidence: number; // 0..1 (< 0.85 highlighted amber in verification grid)
  rawText: string;
}

export interface QtyReadIssue {
  raw: string;
  reason: 'not_whole' | 'negative' | 'unreadable';
  /** The quantity the reader put on the line instead (0). */
  parsedAs: number;
}

export interface MoneyReadIssue {
  raw: string;
  /** The value the reader put on the line instead. */
  parsedAs: number;
}

export interface DraftInvoiceLine {
  /** Pack-first receiving binds this draft to the selected catalogue item. */
  labelProductId?: string;
  rowId?: string;
  lineIndex: number;
  supplierCode?: string | null;
  gtin?: string | null;
  description: string;
  packText: string;
  packBaseQty: number;
  batchNo: string;
  /**
   * The person marked this line "No batch on invoice". The batch then comes from the pack (scan
   * or type); with none there either, an automatic batch id is made when the owner allows it.
   */
  noBatchOnInvoice?: boolean;
  /** A non-medicine with no expiry on it (gloves, a cannula). A medicine always needs one. */
  noExpiry?: boolean;
  expiryDate: string | null; // YYYY-MM-DD (month-end when day omitted)
  invoicedQty: number;
  receivedQty: number;
  freeQty: number;
  unitCostUgx: number;
  lineTotalUgx: number;
  /**
   * The quantity cell was not a whole number of units ("2.5", "-2", "1O"): `invoicedQty` was set to
   * `parsedAs` (0) instead of guessing, the cell is amber, and the line cannot be posted until the
   * clerk changes the quantity (review R5-M2).
   */
  qtyIssue?: QtyReadIssue | null;
  /** The free-goods cell was not a whole number: `freeQty` is `parsedAs` (0) until the clerk types it. */
  freeQtyIssue?: QtyReadIssue | null;
  /** The price cell could not be read: `unitCostUgx` is `parsedAs` (0) until the clerk types it. */
  costIssue?: MoneyReadIssue | null;
  /** The amount cell could not be read: `lineTotalUgx` is qty x price (`parsedAs`), to be checked. */
  amountIssue?: MoneyReadIssue | null;
  matchedProductId?: string | null;
  matchedUnitLevel?: string | null;
  /** `cloud`: picked by cloud reading Max from this pharmacy's own products (ADR-040). */
  matchSource?: 'alias' | 'gtin' | 'fuzzy' | 'manual' | 'cloud' | null;
  /** Why cloud reading Max picked this product, or why it picked none (shown under the line). */
  matchNote?: string | null;
  matchScore?: number;
  discrepancyReason?: 'short' | 'damaged' | 'wrong_item' | 'over' | null;
  /**
   * Photo reader only: qty x rate against the amount read on the same row. `mismatch` means one of
   * the three was probably misread; the cells are amber until the clerk confirms them.
   */
  arithmetic?: 'ok' | 'mismatch' | 'unchecked';
  /** Photo reader only: a pen line crossed the batch cell, so the batch needs checking. */
  batchStruck?: boolean;
  /**
   * Suggestions from the NDA register or the non-drug list for a line the catalogue did not match.
   * Suggestions only: the clerk picks one (or none); nothing is created from them automatically.
   */
  referenceSuggestions?: ReferenceSuggestion[];
  /**
   * Cloud reading Max only: what its check of the photo changed on this line, and why. The changed
   * cells are amber too; staff confirm them like any other.
   */
  reviewNotes?: string[];
  verified: boolean;
}

export interface ReferenceSuggestion {
  source: 'nda' | 'non_drug';
  /** NDA registration number, or the non-drug item id. */
  refId: string;
  label: string;
  score: number; // 0..1
}

export interface DraftInvoice {
  sourceTier: ExtractionTier;
  supplierName: string;
  invoiceNo: string;
  invoiceDate: string | null; // YYYY-MM-DD
  subtotalUgx: number;
  discountUgx: number;
  taxUgx: number;
  totalUgx: number;
  lines: DraftInvoiceLine[];
}

export interface ImageOrPdf {
  kind: 'image' | 'pdf' | 'csv' | 'xlsx';
  name: string;
  data: Uint8Array | Blob | string;
}

export interface Extractor {
  id: string;
  available(): Promise<boolean>;
  extractInvoice(pages: ImageOrPdf[]): Promise<DraftInvoice & { confidences: CellConfidence[] }>;
}

export interface PositionedTextToken {
  text: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  confidence?: number; // 0..1 (1.0 for digital PDF text layer)
}

export interface CsvColumnMap {
  description: number;
  pack?: number | null;
  batchNo?: number | null;
  expiryDate?: number | null;
  invoicedQty: number;
  freeQty?: number | null;
  unitCostUgx: number;
  lineTotalUgx?: number | null;
  supplierCode?: number | null;
  gtin?: number | null;
}

export interface DataCaptureBundle {
  schemaVersion: 1;
  exportedAt: string;
  consentGranted: true;
  sourceKind: 'invoice' | 'pack_photo';
  sourceTier: ExtractionTier;
  redacted: boolean;
  document: {
    fileName: string;
    mimeType: string;
    sha256: string;
    base64Data?: string;
  };
  verifiedGrn: {
    supplierName: string;
    invoiceNo: string;
    invoiceDate: string;
    subtotalUgx: number;
    discountUgx: number;
    taxUgx: number;
    totalUgx: number;
    lines: Array<{
      description: string;
      packText: string;
      packBaseQty: number;
      batchNo: string;
      expiryDate: string;
      invoicedQty: number;
      receivedQty: number;
      freeQty: number;
      unitCostUgx: number;
      lineTotalUgx: number;
      matchedProductId: string | null;
      matchedUnitLevel: string | null;
      discrepancyReason: string | null;
    }>;
  };
}
