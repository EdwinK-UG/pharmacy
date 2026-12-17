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
 * - Trailing s/'s or unit words: "100s", "100's", "30 tabs", "24 caps", "10 strips"
 * - Container + count: "Box of 30", "Box/100", "Pack 24", "Strip of 10", "Tin 100"
 *
 * Rejects unrecognised, zero, negative, fractional, or ambiguous strings (such as "100ml/5ml",
 * "10x", or "abc") so the caller can ask the person rather than guessing.
 */
export function parsePackBaseQty(raw: string | null | undefined): PackSizeParseResult {
  if (raw === null || raw === undefined) return { value: null, invalid: false };
  const trimmed = raw.trim();
  if (trimmed === '') return { value: null, invalid: false };

  // 1. Plain positive integer: "100"
  if (/^\d+$/.test(trimmed)) {
    return validCount(Number.parseInt(trimmed, 10));
  }

  // 2. Multiplication grids: "1x100", "10 x 10", "2*14", "10×10", "10x10x1", optional unit suffix
  const multMatch =
    /^(\d+)\s*[xX*×]\s*(\d+)(?:\s*[xX*×]\s*(\d+))?(?:\s*(?:'?s|tabs?|tablets?|caps?|capsules?|strips?|packs?|sachets?|vials?|ampoules?|amps?|pcs?|pieces?|units?))?$/i.exec(
      trimmed,
    );
  if (multMatch?.[1] && multMatch[2]) {
    const a = Number.parseInt(multMatch[1], 10);
    const b = Number.parseInt(multMatch[2], 10);
    const c = multMatch[3] ? Number.parseInt(multMatch[3], 10) : 1;
    if (a <= 0 || b <= 0 || c <= 0) return { value: null, invalid: true };
    return validCount(a * b * c);
  }

  // 3. Count with suffix: "100s", "100's", "30 tabs", "24 caps", "10 strips"
  const suffixMatch =
    /^(\d+)\s*(?:'?s|tabs?|tablets?|caps?|capsules?|strips?|packs?|sachets?|vials?|ampoules?|amps?|pcs?|pieces?|units?)$/i.exec(
      trimmed,
    );
  if (suffixMatch?.[1]) {
    return validCount(Number.parseInt(suffixMatch[1], 10));
  }

  // 4. Container + count: "Box of 30", "Box/100", "Box 100", "Pack of 24", "Strip 10", "Tin/50"
  const containerMatch =
    /^(?:box|pack|pkt|strip|tin|jar|carton|ctn|bottle|btl)\s*(?:of|[/:\-\s])\s*(\d+)(?:\s*(?:'?s|tabs?|tablets?|caps?|capsules?|strips?|sachets?|vials?|ampoules?|amps?|pcs?|pieces?|units?))?$/i.exec(
      trimmed,
    );
  if (containerMatch?.[1]) {
    return validCount(Number.parseInt(containerMatch[1], 10));
  }

  return { value: null, invalid: true };
}
