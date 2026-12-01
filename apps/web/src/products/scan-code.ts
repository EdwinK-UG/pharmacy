import { parseScanInput } from '@dawa/core';

/**
 * What a scan means as a product barcode. A GS1 DataMatrix carries a GTIN plus batch, expiry and
 * serial: the product's barcode is the EAN-13 (or GTIN-14), never the whole string. A plain
 * 1D barcode is its own code. Anything else (a name someone typed) is returned unchanged, so the
 * same function serves a scanner, the camera and the keyboard.
 */
export function barcodeFromScan(raw: string): string {
  const text = raw.trim();
  if (!text) return text;
  const parsed = parseScanInput(text);
  if (parsed.kind === 'gs1') return parsed.ean13 ?? parsed.gtin14 ?? text;
  if (parsed.kind === 'barcode') return parsed.code;
  return text;
}
