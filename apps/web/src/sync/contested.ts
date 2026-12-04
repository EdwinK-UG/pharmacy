/**
 * Barcodes two devices gave to two different products while offline (ADR-025 §2, review #84):
 * sync kept the first claim, so scanning the code now finds THAT product. Until the owner fixes it,
 * the till does not add such a scan by itself.
 */
import { listSyncConflicts } from '@dawa/core';
import { getAppLedger } from '../db/client.js';

let contested = new Set<string>();

/**
 * The forms one printed code can be stored under: a GTIN-14 with a leading 0 is the EAN-13 without
 * it, and the other way round.
 */
export function codeVariants(code: string): string[] {
  const out = [code];
  if (/^0\d{13}$/.test(code)) out.push(code.slice(1));
  if (/^\d{13}$/.test(code)) out.push(`0${code}`);
  return out;
}

/**
 * True when any code a scan carries (a plain code, or a GS1 element string's GTIN-14 and EAN-13),
 * in any of its forms, is a contested one: whichever form the lookup matched, it is refused.
 */
export function isContestedScan(codes: readonly (string | null | undefined)[]): boolean {
  return codes.some((c) => !!c && codeVariants(c).some((v) => contested.has(v)));
}

export function isContestedBarcode(code: string): boolean {
  return isContestedScan([code]);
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
