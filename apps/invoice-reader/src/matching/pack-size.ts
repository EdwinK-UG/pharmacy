export interface PackSizeParseResult {
  /** Parsed positive integer base units per pack, or null when blank or invalid. */
  value: number | null;
  /** True when a non-empty string could not be parsed cleanly as a pack size. */
  invalid: boolean;
}

const MAX_PACK_QTY = 100_000;

function validCount(n: number): PackSizeParseResult {
  if (!Number.isSafeInteger(n) || n <= 0 || n > MAX_PACK_QTY) {
    return { value: null, invalid: true };
  }
  return { value: n, invalid: false };
}

/**
 * Parses common pharmacy pack-size strings into whole base units per pack:
 * - Plain positive integer: "100" -> 100
 * - Multiplication grids: "1x100" -> 100, "10x10" -> 100, "2 x 14" -> 28, "10x10x1" -> 100
 * - Volume-only liquids: "100ml", "60 ml", "Bottle 100ml" -> 1 (1 sealed bottle in base units)
 * - Trailing s/'s or concrete unit words: "100s", "100's", "30 tabs", "24 caps", "12 sachets"
 * - Container + concrete count: "Box of 30", "Box/100", "Pack 24", "Strip 10", "Tin 100"
 *
 * Rejects strip-only / pack-only counts ("10 strips", "3 packs", "Box of 10 strips") because they
 * do not specify tablets per strip/pack, as well as mixed/ambiguous strings ("100ml/5ml",
 * "125mg/5ml", "10x", "0", "abc") so the app asks the person rather than guessing.
 */
export function parsePackBaseQty(raw: string | null | undefined): PackSizeParseResult {
  if (raw === null || raw === undefined) return { value: null, invalid: false };
  const trimmed = raw.trim();
  if (trimmed === '') return { value: null, invalid: false };

  // 1. Plain positive integer: "100"
  if (/^\d+$/.test(trimmed)) {
    return validCount(Number.parseInt(trimmed, 10));
  }

  // 2. Volume-only liquid bottle: "100ml", "60 ml", "Bottle 100ml", "Btl of 60ml" -> 1 bottle.
  //    Anchored so mixed/concentration forms like "100ml/5ml" or "125mg/5ml" are rejected.
  const liquidMatch = /^(?:(?:bottle|btl)\s*(?:of\s+|[/:\-\s])?)?(\d+)\s*ml$/i.exec(trimmed);
  if (liquidMatch?.[1]) {
    const vol = Number.parseInt(liquidMatch[1], 10);
    if (!Number.isSafeInteger(vol) || vol <= 0) return { value: null, invalid: true };
    return { value: 1, invalid: false };
  }

  // 3. Multiplication grids: "1x100", "10 x 10", "2*14", "10×10", "10x10x1", optional concrete unit
  //    (never "strips" or "packs", which leave tablets-per-strip unknown).
  const multMatch =
    /^(\d+)\s*[xX*×]\s*(\d+)(?:\s*[xX*×]\s*(\d+))?(?:\s*(?:'?s|tabs?|tablets?|caps?|capsules?|sachets?|vials?|ampoules?|amps?|pcs?|pieces?|units?))?$/i.exec(
      trimmed,
    );
  if (multMatch?.[1] && multMatch[2]) {
    const a = Number.parseInt(multMatch[1], 10);
    const b = Number.parseInt(multMatch[2], 10);
    const c = multMatch[3] ? Number.parseInt(multMatch[3], 10) : 1;
    if (a <= 0 || b <= 0 || c <= 0) return { value: null, invalid: true };
    return validCount(a * b * c);
  }

  // 4. Count with concrete base-unit suffix: "100s", "100's", "30 tabs", "24 caps".
  //    Does NOT accept "10 strips" or "3 packs".
  const suffixMatch =
    /^(\d+)\s*(?:'?s|tabs?|tablets?|caps?|capsules?|sachets?|vials?|ampoules?|amps?|pcs?|pieces?|units?)$/i.exec(
      trimmed,
    );
  if (suffixMatch?.[1]) {
    return validCount(Number.parseInt(suffixMatch[1], 10));
  }

  // 5. Container + concrete count: "Box of 30", "Box/100", "Box 100", "Pack of 24", "Strip 10", "Tin/50".
  //    Does NOT accept "Box of 10 strips" or "Box of 3 packs".
  const containerMatch =
    /^(?:box|pack|pkt|strip|tin|jar|carton|ctn|bottle|btl)\s*(?:of|[/:\-\s])\s*(\d+)(?:\s*(?:'?s|tabs?|tablets?|caps?|capsules?|sachets?|vials?|ampoules?|amps?|pcs?|pieces?|units?))?$/i.exec(
      trimmed,
    );
  if (containerMatch?.[1]) {
    return validCount(Number.parseInt(containerMatch[1], 10));
  }

  return { value: null, invalid: true };
}
