import type { DataCaptureBundle, DraftInvoice } from './types.js';

/**
 * Builds a consented Data Capture Kit bundle (PLAN §5.5 / §5.6, HANDOFF §3 M06) for export
 * into git-ignored `data/fixtures-private/`.
 *
 * Enforces explicit opt-in consent (`consentGranted === true`) and strips any personal
 * customer/patient fields. Never called automatically.
 */
export async function buildConsentedCaptureBundle(params: {
  consentGranted: boolean;
  sourceKind: 'invoice' | 'pack_photo';
  fileName: string;
  mimeType: string;
  rawBytes: Uint8Array;
  draft: DraftInvoice;
  redacted?: boolean;
  exportedAtIso?: string;
}): Promise<DataCaptureBundle> {
  if (!params.consentGranted) {
    throw new Error(
      'Data Capture Kit export requires explicit opt-in consent (consentGranted: true).',
    );
  }

  const hashCopy = new Uint8Array(params.rawBytes.byteLength);
  hashCopy.set(params.rawBytes);
  const hashBuf = await crypto.subtle.digest('SHA-256', hashCopy.buffer);
  const sha256 = Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  // Convert raw bytes to base64 without Node-only Buffer dependency (works in browser + Node)
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < params.rawBytes.length; i += chunkSize) {
    const slice = params.rawBytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  const base64Data = btoa(binary);

  return {
    schemaVersion: 1,
    exportedAt: params.exportedAtIso ?? new Date().toISOString(),
    consentGranted: true,
    sourceKind: params.sourceKind,
    sourceTier: params.draft.sourceTier,
    redacted: params.redacted ?? true,
    document: {
      fileName: params.fileName,
      mimeType: params.mimeType,
      sha256,
      base64Data,
    },
    verifiedGrn: {
      supplierName: params.draft.supplierName,
      invoiceNo: params.draft.invoiceNo,
      invoiceDate: params.draft.invoiceDate ?? new Date().toISOString().slice(0, 10),
      subtotalUgx: params.draft.subtotalUgx,
      discountUgx: params.draft.discountUgx,
      taxUgx: params.draft.taxUgx,
      totalUgx: params.draft.totalUgx,
      lines: params.draft.lines.map((l) => ({
        description: l.description,
        packText: l.packText,
        packBaseQty: l.packBaseQty,
        batchNo: l.batchNo,
        expiryDate: l.expiryDate ?? '',
        invoicedQty: l.invoicedQty,
        receivedQty: l.receivedQty,
        freeQty: l.freeQty,
        unitCostUgx: l.unitCostUgx,
        lineTotalUgx: l.lineTotalUgx,
        matchedProductId: l.matchedProductId ?? null,
        matchedUnitLevel: l.matchedUnitLevel ?? null,
        discrepancyReason: l.discrepancyReason ?? null,
      })),
    },
  };
}
