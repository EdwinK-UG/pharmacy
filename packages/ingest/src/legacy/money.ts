import type { LegacyLot, ParseWarning, SellPriceIssue } from './bundle.js';

/**
 * Money and quantity normalisers for legacy move-in imports.
 *
 * Rules:
 * - Money is whole UGX integers using `Math.round` (never `Math.floor`, never string truncation).
 * - Reject `NaN`, `Infinity`, Excel error strings, and unit prices above 50,000,000 UGX.
 * - Quantities are whole signed integers (so negative stock is detected and reported, not clamped).
 */

export const MAX_UNIT_PRICE_UGX = 50_000_000;

const EXCEL_ERROR_RE = /^#(?:VALUE!|N\/A|REF!|DIV\/0!|NAME\?|NUM!|NULL!|GETTING_DATA)$/i;

export interface ParsedMoney {
  /** Whole UGX integer via `Math.round`, or null when missing/invalid/negative/too_high. */
  value: number | null;
  /** Exact parsed numeric value before rounding, or null when invalid. */
  exact: number | null;
  issue: SellPriceIssue | null;
}

export function isExcelErrorText(raw: string): boolean {
  return EXCEL_ERROR_RE.test(raw.trim());
}

/**
 * Parses a money value (number or string like `"12,500/="`, `"UGX 1,250.60"`, `"316.6666"`).
 * Note: `0` returns `{ value: 0, exact: 0, issue: 'zero' }` so callers can either
 * reject zero (retail sell price) or accept zero (cost price).
 */
export function parseMoneyUgx(raw: unknown): ParsedMoney {
  if (raw === null || raw === undefined) {
    return { value: null, exact: null, issue: 'missing' };
  }

  let exact: number;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return { value: null, exact: null, issue: 'non_numeric' };
    }
    exact = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return { value: null, exact: null, issue: 'missing' };
    }
    if (isExcelErrorText(trimmed)) {
      return { value: null, exact: null, issue: 'non_numeric' };
    }
    // Strip currency labels (UGX, USh, Shs, each with or without a dot: "USh. 1000" is 1000, not
    // 0.1, review R5-N2), trailing /= or /- (or /=-), commas, and spaces.
    const cleaned = trimmed
      .replace(/^(?:UGX|USH|SHS?)\.?\s*/i, '')
      .replace(/\s*(?:UGX|USH|SHS?)\.?$/i, '')
      .replace(/\s*\/[=-]+\s*$/, '')
      .replace(/[,\s]/g, '');

    if (cleaned.length === 0) {
      return { value: null, exact: null, issue: 'missing' };
    }
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(cleaned)) {
      return { value: null, exact: null, issue: 'non_numeric' };
    }
    exact = Number(cleaned);
    if (!Number.isFinite(exact)) {
      return { value: null, exact: null, issue: 'non_numeric' };
    }
  } else {
    return { value: null, exact: null, issue: 'non_numeric' };
  }

  if (exact < 0) {
    return { value: null, exact, issue: 'negative' };
  }
  if (exact === 0) {
    return { value: 0, exact: 0, issue: 'zero' };
  }
  const rounded = Math.round(exact);
  if (rounded > MAX_UNIT_PRICE_UGX) {
    return { value: null, exact, issue: 'too_high' };
  }
  return { value: rounded, exact, issue: null };
}

/**
 * Parses a retail selling price: must be strictly positive (> 0) and <= MAX_UNIT_PRICE_UGX.
 */
export function parseSellPriceUgx(raw: unknown): {
  priceUgx: number | null;
  issue: SellPriceIssue | null;
} {
  const parsed = parseMoneyUgx(raw);
  if (parsed.issue !== null || parsed.value === null || parsed.value <= 0) {
    return { priceUgx: null, issue: parsed.issue ?? 'missing' };
  }
  return { priceUgx: parsed.value, issue: null };
}

/**
 * Parses a wholesale price: returns positive integer UGX, or null if blank/zero/invalid.
 */
export function parseWholesalePriceUgx(raw: unknown): number | null {
  const parsed = parseMoneyUgx(raw);
  if (parsed.issue !== null || parsed.value === null || parsed.value <= 0) {
    return null;
  }
  return parsed.value;
}

/**
 * Parses a unit cost price: allows 0 (unknown cost in opening stock counts).
 * Missing, invalid, negative, or out-of-range values resolve to 0 with `missing: true`.
 */
export function parseCostUgx(raw: unknown): {
  costUgx: number;
  exactCost: number;
  missing: boolean;
} {
  const parsed = parseMoneyUgx(raw);
  if (parsed.value === null || parsed.exact === null) {
    return { costUgx: 0, exactCost: 0, missing: true };
  }
  return {
    costUgx: parsed.value,
    exactCost: parsed.exact,
    missing: parsed.value === 0,
  };
}

export interface ParsedQuantity {
  /** Whole integer value (`Math.floor` for positive fractional values, `Math.trunc` for negative), or null. */
  value: number | null;
  /** Exact parsed numeric value before truncation, or null. */
  exact: number | null;
  /** True when the parsed number was not an integer (e.g. `0.5`, `2.5`). */
  fractional: boolean;
  /** True when the cell was empty: there is no quantity at all. */
  blank: boolean;
  /**
   * True when the cell held something that is not a quantity ("1O", "#VALUE!", "twelve"). Such a
   * row is never dropped or counted as zero: the owner types the quantity (review R5-M1).
   */
  unreadable: boolean;
  /** The unit word after the number ("12 tabs" is 12, word "tabs"), lower-case; null for a bare number. */
  unitWord: string | null;
}

/**
 * Unit words an owner types after a stock count. Only a number followed by one of these is read
 * ("12 pcs", "2 boxes", "10 (tabs)"); anything else around a number makes the cell unreadable.
 */
const QTY_UNIT_WORDS =
  'pcs?|pieces?|tabs?|tablets?|caps?|capsules?|box(?:es)?|btls?|bottles?|packs?|pkts?|strips?|units?|nos?|sachets?|vials?|amps?|ampoules?|tubes?|ctns?|cartons?';
const QTY_WITH_UNIT = new RegExp(
  `^([+-]?(?:\\d+\\.?\\d*|\\.\\d+))\\(?(${QTY_UNIT_WORDS})\\)?\\.?$`,
  'i',
);
const NO_QUANTITY = { value: null, exact: null, fractional: false, unitWord: null } as const;

/**
 * Parses a signed quantity and explicitly reports whether it was fractional, so callers never
 * silently turn `0.5` into `1` or silently drop `0.4` into zero-stock. A blank cell and a cell
 * that could not be read are told apart (`blank` / `unreadable`); a unit word after the number is
 * read and reported (`unitWord`).
 */
export function parseQuantity(raw: unknown): ParsedQuantity {
  if (raw === null || raw === undefined) return { ...NO_QUANTITY, blank: true, unreadable: false };
  let num: number;
  let unitWord: string | null = null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { ...NO_QUANTITY, blank: false, unreadable: true };
    num = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return { ...NO_QUANTITY, blank: true, unreadable: false };
    const cleaned = trimmed.replace(/[,\s]/g, '');
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(cleaned)) {
      num = Number(cleaned);
    } else {
      const withUnit = QTY_WITH_UNIT.exec(cleaned);
      if (!withUnit?.[1] || !withUnit[2]) {
        return { ...NO_QUANTITY, blank: false, unreadable: true };
      }
      num = Number(withUnit[1]);
      unitWord = withUnit[2].toLowerCase();
    }
    if (!Number.isFinite(num)) return { ...NO_QUANTITY, blank: false, unreadable: true };
  } else {
    return { ...NO_QUANTITY, blank: false, unreadable: true };
  }

  const fractional = !Number.isInteger(num);
  return {
    value: fractional ? Math.trunc(num) : num,
    exact: num,
    fractional,
    blank: false,
    unreadable: false,
    unitWord,
  };
}

/** The warning for a quantity cell that could not be read (review R5-M1), in plain words. */
export function unreadableQuantityWarning(
  row: number,
  field: string,
  raw: string,
  table?: string,
): ParseWarning {
  return {
    code: 'quantity_unreadable',
    message: `Row ${String(row)}: the quantity "${raw}" could not be read. Type the quantity in the review, or leave the row out.`,
    row,
    field,
    raw,
    ...(table ? { table } : {}),
  };
}

/** What a lot records about a quantity cell that was not a bare number. */
export function quantityNote(
  q: ParsedQuantity,
  raw: string,
): Pick<LegacyLot, 'quantityUnreadable' | 'quantityRaw'> {
  if (q.unreadable) return { quantityUnreadable: true, quantityRaw: raw };
  if (q.unitWord) return { quantityRaw: raw };
  return {};
}

/**
 * Parses a signed whole integer quantity (preserves negative values so negative stock is detected).
 * Returns null if blank or non-numeric. For fractional-aware callers, prefer `parseQuantity`.
 */
export function parseQuantityInt(raw: unknown): number | null {
  return parseQuantity(raw).value;
}

/**
 * Computes the quantity-weighted average cost for merged lots, rounded with `Math.round`.
 */
export function weightedAverageCostUgx(
  lots: ReadonlyArray<{ quantity: number; exactCost: number }>,
): { costUgx: number; exactCost: number; totalExact: number } {
  let totalQty = 0;
  let totalExact = 0;
  for (const lot of lots) {
    if (lot.quantity <= 0) continue;
    totalQty += lot.quantity;
    totalExact += lot.quantity * lot.exactCost;
  }
  if (totalQty <= 0) {
    return { costUgx: 0, exactCost: 0, totalExact: 0 };
  }
  const exactCost = totalExact / totalQty;
  return {
    costUgx: Math.round(exactCost),
    exactCost,
    totalExact,
  };
}
