import { normalizeExpiry, type DraftInvoiceLine } from '@dawa/ingest';

// The worker returns only provisional values. Never import approval or matching state.
export function parseLayoutRows(data: unknown): DraftInvoiceLine[] {
  if (!Array.isArray(data) || data.length > 500) return [];
  const lines: DraftInvoiceLine[] = [];
  for (const row of data as unknown[]) {
    if (!Array.isArray(row) || row.length !== 7) return [];
    const [name, q, batch, month, price, amount, notes] = row as unknown[];
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      typeof q !== 'number' ||
      !Number.isSafeInteger(q) ||
      q <= 0 ||
      typeof price !== 'number' ||
      !Number.isFinite(price) ||
      price <= 0 ||
      typeof amount !== 'number' ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      (batch != null && typeof batch !== 'string') ||
      (month != null && typeof month !== 'string') ||
      !Array.isArray(notes) ||
      !notes.every((v: unknown) => typeof v === 'string')
    )
      return [];
    const expiryDate = month ? normalizeExpiry(month) : null;
    const flags = notes as string[];
    lines.push({
      lineIndex: lines.length,
      description: name,
      packText: "1's",
      packBaseQty: 1,
      batchNo: batch ?? '',
      expiryDate,
      invoicedQty: q,
      receivedQty: q,
      freeQty: 0,
      unitCostUgx: price,
      lineTotalUgx: amount,
      arithmetic:
        flags.some((n) => n.includes('mismatch')) || Math.abs(q * price - amount) > 0.51
          ? 'mismatch'
          : flags.some((n) => n.includes('derived'))
            ? 'unchecked'
            : 'ok',
      reviewNotes: ['Verify pack, free units and printed values.', ...flags],
      verified: false,
    });
  }
  return lines;
}

export async function readLayout(file: Blob): Promise<DraftInvoiceLine[]> {
  if (
    typeof Worker === 'undefined' ||
    typeof WebAssembly === 'undefined' ||
    !('Suspending' in WebAssembly) ||
    file.size > 25 * 1024 * 1024
  )
    return [];
  try {
    const worker = new Worker('/ocr-models/layout-v1/worker.js');
    try {
      return await new Promise<DraftInvoiceLine[]>((resolve) => {
        const timer = setTimeout(() => resolve([]), 180000);
        function finish(data: unknown) {
          clearTimeout(timer);
          resolve(parseLayoutRows(data));
        }
        worker.onerror = () => finish(null);
        worker.onmessageerror = () => finish(null);
        worker.onmessage = (e: MessageEvent<unknown>) => finish(e.data);
        worker.postMessage(file);
      });
    } finally {
      worker.terminate();
    }
  } catch {
    return [];
  }
}
