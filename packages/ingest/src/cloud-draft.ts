import type { CloudInvoiceHeader, CloudInvoiceLine, CloudLineField } from '@dawa/cloud-reading';
import { normalizeExpiry, normalizePack, stripRowSerialsDetailed } from './normalizers.js';
import type { CellConfidence, CellFieldName, DraftInvoice, DraftInvoiceLine } from './types.js';

/**
 * What the cloud reader (ADR-022) returns, in the shape of the offline reader's draft, so the same
 * receiving grid, product matcher, arithmetic checks and "digital tick" take it unchanged.
 * Cells the reader or its checks were unsure of get a low confidence: the grid shows them amber
 * and staff must confirm them (PLAN §5.1 step 4).
 */
export interface CloudInvoiceInput {
  header: CloudInvoiceHeader;
  lines: readonly CloudInvoiceLine[];
}

const FIELD_OF: Record<CloudLineField, CellFieldName> = {
  description: 'description',
  packText: 'pack',
  qty: 'invoicedQty',
  freeQty: 'freeQty',
  batchNo: 'batchNo',
  expiryDate: 'expiryDate',
  unitCost: 'unitCostUgx',
  lineTotal: 'lineTotalUgx',
};

const SURE = 0.97;
const CHECK = 0.5;
const MISSING = 0.4;

export function draftFromCloudInvoice(
  input: CloudInvoiceInput,
): DraftInvoice & { confidences: CellConfidence[] } {
  const confidences: CellConfidence[] = [];
  const names = stripRowSerialsDetailed(input.lines.map((l) => l.description));
  const lines: DraftInvoiceLine[] = input.lines.map((line, lineIndex) => {
    const l = { ...line, description: names[lineIndex]?.text ?? line.description };
    const nameCleaned = names[lineIndex]?.stripped === true;
    const pack = normalizePack(l.packText);
    const expiryDate = l.expiryDate ? normalizeExpiry(l.expiryDate) : null;
    const unsure = new Set<CellFieldName>(l.uncertain.map((f) => FIELD_OF[f]));
    const present: Array<[CellFieldName, string, boolean]> = [
      ['description', line.description, l.description !== ''],
      ['pack', l.packText, l.packText !== ''],
      ['batchNo', l.batchNo, l.batchNo !== ''],
      ['expiryDate', l.expiryDate ?? '', expiryDate !== null],
      ['invoicedQty', String(l.qty), l.qty > 0],
      ['unitCostUgx', String(l.unitCost), l.unitCost > 0],
      ['lineTotalUgx', String(l.lineTotal), l.lineTotal > 0],
    ];
    for (const [field, rawText, ok] of present) {
      const confidence = !ok
        ? MISSING
        : unsure.has(field) || (field === 'description' && nameCleaned)
          ? CHECK
          : SURE;
      confidences.push({ lineIndex, field, confidence, rawText });
    }
    return {
      lineIndex,
      description: l.description,
      packText: l.packText || `${String(pack.baseQty)}'s`,
      packBaseQty: pack.baseQty,
      batchNo: l.batchNo,
      expiryDate,
      invoicedQty: l.qty,
      receivedQty: l.qty,
      freeQty: l.freeQty,
      unitCostUgx: l.unitCost,
      lineTotalUgx: l.lineTotal,
      arithmetic: l.arithmetic,
      ...(l.reviewNotes && l.reviewNotes.length > 0 ? { reviewNotes: [...l.reviewNotes] } : {}),
      verified: false,
    };
  });
  const subtotalUgx = lines.reduce((sum, l) => sum + l.lineTotalUgx, 0);
  return {
    sourceTier: 'T3_CLOUD',
    supplierName: input.header.supplier,
    invoiceNo: input.header.invoiceNo,
    invoiceDate: input.header.invoiceDate,
    subtotalUgx,
    discountUgx: 0,
    taxUgx: 0,
    totalUgx: input.header.total ?? subtotalUgx,
    lines,
    confidences,
  };
}
