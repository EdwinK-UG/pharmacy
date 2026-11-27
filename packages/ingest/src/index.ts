export type ExtractorTier = 'T0' | 'T1' | 'T2' | 'T3';

export interface CellConfidence {
  lineIndex: number;
  field: string;
  confidence: number;
}

export interface DraftInvoice {
  supplierName?: string;
  invoiceNo?: string;
  invoiceDate?: string;
  lines: Array<{
    description: string;
    qty?: number;
    unitCostUgx?: number;
    batchNo?: string;
    expiry?: string;
  }>;
}

/** Pluggable invoice/document extractor interface (PLAN §5.4). */
export interface Extractor {
  readonly id: string;
  readonly tier: ExtractorTier;
  available(): Promise<boolean>;
  extractInvoice(pages: Uint8Array[]): Promise<DraftInvoice & { confidences: CellConfidence[] }>;
}

export {
  evaluateOcrTokenRecall,
  SYNTHETIC_UGANDA_INVOICE,
  type SyntheticInvoiceFixture,
  type SyntheticInvoiceLine,
} from './synthetic-invoice.js';
