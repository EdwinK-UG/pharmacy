/**
 * Barcodes two devices gave to two different products while offline (ADR-025 §2, review #84):
 * sync kept the first claim, so scanning the code now finds THAT product. Until the owner fixes it,
 * the till does not add such a scan by itself.
 */
import { listSyncConflicts } from '@dawa/core';
import { getAppLedger } from '../db/client.js';

let contested = new Set<string>();

export function isContestedBarcode(code: string): boolean {
  return contested.has(code);
}

/** Re-reads the open barcode clashes (after a sync brought changes, or a fix). */
export async function refreshContested(): Promise<void> {
  try {
    const { db } = await getAppLedger();
    const open = await listSyncConflicts(db);
    contested = new Set(open.filter((c) => c.kind === 'barcode_code').map((c) => c.code));
  } catch {
    // Keep the last known set: a busy database is not a reason to drop a warning.
  }
}

/** Test only. */
export function setContestedForTest(codes: readonly string[]): void {
  contested = new Set(codes);
}
