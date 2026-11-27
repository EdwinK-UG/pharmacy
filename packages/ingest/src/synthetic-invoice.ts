export interface SyntheticInvoiceLine {
  description: string;
  pack: string;
  batchNo: string;
  expiry: string;
  qty: number;
  unitCostUgx: number;
  amountUgx: number;
}

export interface SyntheticInvoiceFixture {
  supplierName: string;
  invoiceNo: string;
  invoiceDate: string;
  lines: SyntheticInvoiceLine[];
  totalUgx: number;
  expectedKeyTokens: string[];
}

/**
 * Deterministic synthetic Ugandan wholesale pharmacy invoice used for Phase 0 OCR benchmarking.
 * Contains no real supplier, patient, or pilot data (HANDOFF §6).
 */
export const SYNTHETIC_UGANDA_INVOICE: SyntheticInvoiceFixture = {
  supplierName: 'KAMPALA PHARMA DISTRIBUTORS LTD',
  invoiceNo: 'INV-2026-0418',
  invoiceDate: '15/11/2026',
  lines: [
    {
      description: 'AMOXICILLIN 500MG CAPS',
      pack: '10X10',
      batchNo: 'AMX2604',
      expiry: '08/2028',
      qty: 10,
      unitCostUgx: 18500,
      amountUgx: 185000,
    },
    {
      description: 'PARACETAMOL 500MG TABS',
      pack: '10X10',
      batchNo: 'PCM9912',
      expiry: '11/2028',
      qty: 20,
      unitCostUgx: 4500,
      amountUgx: 90000,
    },
    {
      description: 'METRONIDAZOLE 400MG TABS',
      pack: '10X10',
      batchNo: 'MTR5521',
      expiry: '05/2028',
      qty: 15,
      unitCostUgx: 7200,
      amountUgx: 108000,
    },
    {
      description: 'CIPROFLOXACIN 500MG TABS',
      pack: '10X10',
      batchNo: 'CPR3310',
      expiry: '09/2028',
      qty: 8,
      unitCostUgx: 14000,
      amountUgx: 112000,
    },
    {
      description: 'OMEPRAZOLE 20MG CAPS',
      pack: '10X10',
      batchNo: 'OMP7784',
      expiry: '03/2029',
      qty: 12,
      unitCostUgx: 9500,
      amountUgx: 114000,
    },
  ],
  totalUgx: 609000,
  expectedKeyTokens: [
    'INV-2026-0418',
    'AMOXICILLIN',
    'AMX2604',
    'PARACETAMOL',
    'PCM9912',
    'METRONIDAZOLE',
    'MTR5521',
    'CIPROFLOXACIN',
    'CPR3310',
    'OMEPRAZOLE',
    'OMP7784',
    '609,000',
  ],
};

export function evaluateOcrTokenRecall(
  recognizedLines: readonly string[],
  expectedTokens: readonly string[],
): { found: string[]; missing: string[]; recall: number } {
  const haystack = recognizedLines.join(' ').toUpperCase().replace(/\s+/g, ' ');
  const found: string[] = [];
  const missing: string[] = [];
  for (const token of expectedTokens) {
    const norm = token.toUpperCase();
    if (haystack.includes(norm) || haystack.replace(/,/g, '').includes(norm.replace(/,/g, ''))) {
      found.push(token);
    } else {
      missing.push(token);
    }
  }
  const recall = expectedTokens.length === 0 ? 1 : found.length / expectedTokens.length;
  return { found, missing, recall };
}
