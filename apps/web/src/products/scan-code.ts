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
  let parsed;
  try {
    parsed = parseScanInput(text);
  } catch {
    // A GS1-looking string with an impossible date: not a barcode we can read, so leave the text.
    return text;
  }
  if (parsed.kind === 'gs1') return parsed.ean13 ?? parsed.gtin14 ?? text;
  if (parsed.kind === 'barcode') return parsed.code;
  return text;
}

/** The batch and expiry a GS1 pack code carries. The serial (AI 21) is never a batch. */
export interface PackFields {
  /** Batch / lot from AI(10), or null when the code has none. */
  batchNo: string | null;
  /** Expiry as YYYY-MM-DD (AI(17); day 00 is already resolved to the month's last day). */
  expiryIso: string | null;
  /** Expiry as MM/YYYY, the form the count screen types for a month-end date. */
  expiryMmYyyy: string | null;
  /**
   * What to put in an expiry field so the SAME date is stored: MM/YYYY (read as the month's last
   * day) only when the code's date is a month end, else the exact DD/MM/YYYY.
   */
  expiryField: string | null;
  /** The code also carried a serial number; it is ignored (it is per pack, not per batch). */
  hadSerial: boolean;
  /**
   * The scanner sent the code without its separators and the batch / expiry were split by a guess:
   * show them as "check it" (review R5-S6).
   */
  guessed: boolean;
}

/**
 * The words for a batch or expiry split by a guess (the scanner sent the code without its
 * separators, review R5-S6), shared by Receive, Sell and the count screens.
 */
export const GUESSED_NOTE = 'from the pack code: check it';
export const GUESSED_NOTE_TITLE =
  'The scanner sent the 2D code without its separators, so this was worked out by a guess. Check it against the printing; you can change it.';

/** One sentence for a message that names a batch number or expiry the scanner's code gave. */
export function guessedSentence(field: 'batch' | 'expiry'): string {
  return `The scanner sent this code without its separators, so the ${
    field === 'batch' ? 'batch number' : 'expiry date'
  } was worked out by a guess: check it against the pack.`;
}

/** GS1 allows at most 20 characters in AI(10). Longer means a separator was lost: do not trust it. */
const MAX_BATCH_LEN = 20;

/**
 * Batch and expiry from a scan, when it is a GS1 string (camera or USB wedge, with or without the
 * `]d2` prefix and the FNC1 separators, or the printed `(01)...(10)...` form). Null for a plain
 * barcode, a typed name, or a GS1 string with neither batch nor expiry. Never throws.
 */
export function packFieldsFromScan(raw: string): PackFields | null {
  const text = raw.trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = parseScanInput(text);
  } catch {
    return null;
  }
  if (parsed.kind !== 'gs1') return null;
  const batch = parsed.batchNo?.trim() ?? '';
  let batchNo = batch && batch.length <= MAX_BATCH_LEN ? batch : null;
  // No FNC1 and no (AI) brackets, yet a "21" inside the batch: a scanner that drops the separator
  // may have glued the serial onto it. A blank batch is safer than a wrong one.
  if (
    batchNo &&
    !text.includes('\u001d') &&
    !text.includes('(') &&
    batchNo.slice(1).includes('21')
  ) {
    batchNo = null;
  }
  const expiryIso = parsed.expiryDateIso;
  // No FNC1, no brackets, a batch, but no expiry: AI(17) after AI(10) was swallowed into the batch
  // ("...10B2401717280615"). Pharma packs with a batch carry an expiry, so blank the batch.
  if (batchNo && !expiryIso && !text.includes('\u001d') && !text.includes('(')) batchNo = null;
  if (!batchNo && !expiryIso) return null;
  const m = expiryIso ? /^(\d{4})-(\d{2})-\d{2}$/.exec(expiryIso) : null;
  const d = expiryIso ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiryIso) : null;
  const monthEnd = d
    ? Number(d[3]) === new Date(Date.UTC(Number(d[1]), Number(d[2]), 0)).getUTCDate()
    : false;
  return {
    batchNo,
    expiryIso,
    expiryMmYyyy: m ? `${m[2] ?? ''}/${m[1] ?? ''}` : null,
    expiryField: d
      ? monthEnd
        ? `${d[2] ?? ''}/${d[1] ?? ''}`
        : `${d[3] ?? ''}/${d[2] ?? ''}/${d[1] ?? ''}`
      : null,
    hadSerial: parsed.serialNo !== null,
    guessed: parsed.separatorsGuessed,
  };
}
