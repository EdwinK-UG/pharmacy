import { straightenApostrophes } from './normalizers.js';

/**
 * Strict pack-size reading for screens that must never guess a pack size.
 *
 * `normalizePack` (normalizers.ts) is the reader DawaTill's receiving screen uses: it falls back to
 * a pack of 1 when it cannot read the text, because the till's catalogue already knows each
 * product's pack. The functions here never fall back. They return null so the screen asks the
 * person. Both read the shared forms (10x10, 100's, Box/100, Bottle 100ml, plain 100) the same way.
 */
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
 * - Trailing s/'s or concrete unit words: "100s", "100's", "30’s", "30 's", "30 tabs", "24 caps",
 *   "12 sachets" (a number followed by 's is that many per pack; any apostrophe)
 * - Container + concrete count: "Box of 30", "Box/100", "Pack 24", "Strip 10", "Tin 100"
 *
 * Rejects strip-only / pack-only counts ("10 strips", "3 packs", "Box of 10 strips") because they
 * do not specify tablets per strip/pack, as well as mixed/ambiguous strings ("100ml/5ml",
 * "125mg/5ml", "10x", "0", "abc") so the app asks the person rather than guessing.
 */
export function parsePackBaseQty(raw: string | null | undefined): PackSizeParseResult {
  if (raw === null || raw === undefined) return { value: null, invalid: false };
  const trimmed = straightenApostrophes(raw).trim();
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

export interface PackSizeFromName {
  /** Base units per pack read from the name, or null when the name does not say it clearly. */
  value: number | null;
  /** The part of the name the size was read from (e.g. "10x10's"), to show on the line. */
  text: string | null;
}

const NONE: PackSizeFromName = { value: null, text: null };

const COUNT_WORDS =
  'tabs?|tablets?|caps?|capsules?|sachets?|suppositor(?:y|ies)|pessar(?:y|ies)|lozenges?';

/** Counts of packs inside packs ("10 strips", "3 packs") never say how many base units there are. */
const PACKS_ONLY_RE =
  /(?<![\d.])\d+\s*(?:strips?|blisters?|packs?|pkts?|boxes?|cartons?|ctns?)(?![a-z])/i;

/** "10x10", "1x100's", "10x10s", "2 x 14", "7x1x6". Digits glued to a strength ("250mg10x10") count. */
const GRID_RE = /(?<![\d.])(\d+)\s*[x×*]\s*(\d+)(?:\s*[x×*]\s*(\d+))?(?![\d.])(?:'?s(?![a-z]))?/gi;

/** "100s", "10's", "20s": a whole number on its own, followed by s. */
const COUNT_S_RE = /(?<![\w./])\d+\s*'?s(?![a-z])/gi;

/** "30 tabs", "24 caps", "12 sachets". */
const COUNT_WORD_RE = new RegExp(`(?<![\\w./])\\d+\\s*(?:${COUNT_WORDS})(?![a-z])`, 'gi');

/**
 * A count or volume followed by "x" and a number ("5ml x 100", "10's x 10", "30 tabs x 3"): the
 * size is a product of parts that the pack column does not accept either, so the person is asked.
 */
const JOINED_RE = new RegExp(`\\d+\\s*(?:'?s|ml|${COUNT_WORDS})(?![a-z])\\s*[x×*]\\s*\\d`, 'i');

/** "100ml", "2 ML": a volume on its own. "125mg/5ml" is a strength, not a bottle, so it is skipped. */
const VOLUME_RE = /(?<![\w./]|\/\s*)\d+(?:\.\d+)?\s*ml(?![a-z])(?!\s*\/)/gi;

/**
 * Reads a pack size written inside a product name ("Zentol Tab 100s", "Mylocin 500mg Caps 10x10's",
 * "Cough Syrup 100ml") for an invoice line whose pack column is empty. The size is read only when
 * the name says it one way: two different counts, a count and a volume, three-part grids ("7x1x6"),
 * packs-only counts ("3 strips"), a grid joined to a measure ("5x4m") or a count or volume
 * followed by "x" and a number ("5ml x 100", "10's x 10") all give null so the person
 * is asked. The part found is read again with `parsePackBaseQty`, so it obeys the same rules as a
 * pack typed by hand.
 */
export function packSizeFromName(name: string | null | undefined): PackSizeFromName {
  if (!name) return NONE;
  let rest = straightenApostrophes(name);
  if (PACKS_ONLY_RE.test(rest) || JOINED_RE.test(rest)) return NONE;

  const counts: string[] = [];
  for (const m of rest.matchAll(GRID_RE)) {
    const after = rest.slice((m.index ?? 0) + m[0].length);
    // "5X4Mtr", "2x5ml": a grid joined to a measure is a size, not a count of units.
    if (/^[a-z]/i.test(after)) continue;
    // "10x10's x 5": a further "x" makes it a grid of more parts.
    if (/^\s*[x×*]\s*\d/i.test(after)) return NONE;
    if (m[3] !== undefined) return NONE;
    counts.push(m[0]);
  }
  rest = rest.replace(GRID_RE, ' ');
  for (const re of [COUNT_S_RE, COUNT_WORD_RE]) {
    for (const m of rest.matchAll(re)) counts.push(m[0]);
    rest = rest.replace(re, ' ');
  }
  const volumes = [...rest.matchAll(VOLUME_RE)].map((m) => m[0]);

  const readAll = (texts: string[]) => texts.map((t) => ({ t: t.trim(), v: parsePackBaseQty(t) }));
  const countReads = readAll(counts);
  const volumeReads = readAll(volumes);
  if ([...countReads, ...volumeReads].some((r) => r.v.value === null)) return NONE;

  if (countReads.length > 0) {
    if (volumeReads.length > 0) return NONE;
    const values = new Set(countReads.map((r) => r.v.value));
    if (values.size !== 1) return NONE;
    const first = countReads[0];
    return first ? { value: first.v.value, text: first.t } : NONE;
  }
  if (volumeReads.length > 0) {
    const sizes = new Set(volumeReads.map((r) => r.t.replace(/\s+/g, '').toLowerCase()));
    if (sizes.size !== 1) return NONE;
    const first = volumeReads[0];
    return first ? { value: first.v.value, text: first.t } : NONE;
  }
  return NONE;
}
