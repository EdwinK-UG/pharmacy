import { looksLikePackText, normalizeExpiry, normalizeUgxCell } from './normalizers.js';
import type { PositionedTextToken as Token } from './types.js';

// A ruled table can join the price, a vertical rule and the "per" unit in one box.
// Insist on the cents field. Never split two adjacent numbers as a price and a unit.
const PRICE_UNIT = /^(\d[\d.,]*[.,]\d{2})[^\d]{0,3}[a-z]{2,7}[^\d]{0,2}$/i;
const WHOLE_QTY = /^(\d{1,5})(?:[.,]0[0o])?\s*([a-z]{2,7})[|:;!)]*$/i;

export function priceText(text: string): string {
  return PRICE_UNIT.exec(text)?.[1] ?? text;
}

export function quantityText(text: string): string {
  // "4.00 Pkt" must not match the unit pattern as "00 Pkt".
  return text.replace(/^(\d{1,5})[.,]0[0o](?=\s*[a-z]{2,7}\b)/i, '$1 ');
}

/** Simplified boxes for finding a repeated qty/rate/amount pattern on a page without a header. */
export function figureTokens(tokens: readonly Token[]): Token[] {
  return tokens.map((t) => {
    const qty = WHOLE_QTY.exec(t.text);
    const text = qty ? qty[1] + ' ' + qty[2] : priceText(t.text);
    return { ...t, text };
  });
}

/** An extra stroke of the right-hand rule sometimes reads as a digit after the cents.
 * Require exact agreement and a unique alternative before changing anything. */
export function checkedMoney(
  qty: number,
  rate: string,
  amount: string,
): { rate: number; amount: number } | null {
  if (!qty) return null;
  const options = (s: string) => {
    const values = new Set<number>();
    for (const x of [
      s,
      s.replace(/^(\d+[,.]\d{3}[.,]\d{2})\d$/, '$1'),
      // A border can touch the cents on a whole-shilling amount. Never
      // correct the integer digits or accept a result without the product.
      s.replace(/^(\d+[,.]\d{3})[.,]0(?:0?[a-z]\d)$/i, '$1.00'),
      s.replace(/^([\d,.]+[.,]\d{2})\D+$/, '$1'),
    ]) {
      const n = normalizeUgxCell(x);
      if (n && n > 0) values.add(n);
    }
    return values;
  };
  const totals = options(amount);
  if (!totals.size) return null;
  const matches = [...options(rate)].filter((r) => totals.has(r * qty));
  const r = matches[0];
  return matches.length === 1 && r ? { rate: r, amount: r * qty } : null;
}

/** Leave split lots blank. Only retain a date explicitly repeated for every lot.
 * Never take a manufacture date for an expiry, or turn a duration into a date. */
export function readDetails(lines: string[]) {
  const batches = lines.filter((s) => /^bat[ch]/i.test(s));
  if (!batches.length) return null;
  const multiple = batches.length > 1;
  const batch = multiple ? '' : (batches[0] ?? '').replace(/^bat[a-z]{1,3}\b[\s:.,-]*/i, '').trim();
  const dates = lines.map((s) => /\bexp[a-z]{0,4}[^\da-z]*([\d].+)/i.exec(s)?.[1]).filter(Boolean);
  const common = dates.length === batches.length && new Set(dates).size === 1;
  const expiry = multiple && !common ? '' : (dates[0] ?? '');
  return { batch, expiry, multiple, quantity: 0 };
}

/** A compact receipt may merge all three figures and lose the two decimal
 * points. Require both pairs of zero cents and just one exact partition of
 * the printed digits. Do not generate any digits or accept a discount. */
export function receiptFigures(raw: string) {
  if (!/^[\d.,\s]+$/.test(raw)) return null;
  const digits = raw.replace(/\D/g, '');
  if (!digits.endsWith('00') || digits.length > 25) return null;
  let match = null;
  for (let i = 1; i <= 4; i++) {
    for (let j = i + 2; j <= digits.length - 6; j++) {
      if (digits.slice(j, j + 2) !== '00') continue;
      const qty = digits.slice(0, i),
        rate = digits.slice(i, j),
        amount = digits.slice(j + 2, -2);
      if ([qty, rate, amount].some((x) => x.startsWith('0') || x.length > 9)) continue;
      if (Number(qty) * Number(rate) !== Number(amount)) continue;
      if (match) return null;
      match = { qty, rate, amount };
    }
  }
  return match;
}

/** Leading punctuation in a labelled lot is often a colon or a table edge.
 * Do not guess which letters are digits. Keep very short printed lots amber. */
export function printedBatch(raw: string, parsed: string, crossCodes = false): string {
  const text = raw
    .toUpperCase()
    .replace(/^[^A-Z0-9]+/, '')
    .trim();
  // Only in an independently aligned lot column with a second, unambiguous
  // alphanumeric code of the same form. This never supplies a pack size.
  if (crossCodes && /^\d+X\d+[A-Z]*$/.test(text) && (/[A-Z]$/.test(text) || /^\d{3,}X/.test(text)))
    return text;
  if (looksLikePackText(text)) return parsed;
  // A mixed prefix and letters inside a code are not reliable evidence of
  // digits. Keep the original reading for review.
  if (/^[A-Z]+\d{2}[A-Z]\d{2,}$/.test(text)) return text;
  if (/^\d{1,2}$/.test(text)) return text;
  // A dot inside an alphanumeric lot is part of the printed identifier.
  // Keep it verbatim. Never treat a decimal or a dotted date as a lot.
  if (/^\d+\.[A-Z]{2,4}\d{3,}$/.test(text)) return text;
  if (/^[A-Z0-9]+\.\d+$/.test(text) && /[A-Z]/.test(text)) return text;
  if (/^[A-Z]{1,4}\s+\d{3,}$/.test(text) && !/^(?:PKT|PCS|BOX|PACK|TAB|CAP) /i.test(text))
    return text.replace(/\s+/, '');
  if (
    !parsed &&
    /^[^a-z0-9]/i.test(raw.trim()) &&
    !/^X/.test(text) &&
    /^[A-Z0-9-]{3,}$/.test(text) &&
    /\d/.test(text) &&
    !/^\d+[A-Z]+$/.test(text)
  )
    return text;
  return parsed;
}

/** Dates with one missing separator. Preserve the normal expiry validation. */
export function printedExpiry(raw: string): string | null {
  const straight = raw
    .replace(/[μµ]/g, 'u')
    .replace(/([a-z]{3})\|-/i, '$1-')
    .replace(/([a-z]{2})\|(?=-)/i, '$1l')
    .replace(/=/g, '-');
  if (straight !== raw) return normalizeExpiry(straight);
  const m = /^(\d{1,2})[- ]?([a-z0-9]{2,4})[- ]?((?:20)?\d{2})$/i.exec(raw);
  if (!/[a-z]/i.test(raw)) return null;
  if (!m?.[2]) return null;
  const month = m[2].toUpperCase();
  if (month.length === 3) return normalizeExpiry(m[1] + '-' + month + '-' + m[3]);
  // One extra or missing glyph in a three-letter month. Require a unique
  // month. For example "JU" could be either June or July, so leave it blank.
  const omitOne = (long: string, short: string) =>
    [...long].some((_, i) => long.slice(0, i) + long.slice(i + 1) === short);
  const months = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'
    .split(' ')
    .filter((a) => omitOne(a, month) || omitOne(month, a));
  return months.length === 1 ? normalizeExpiry(m[1] + '-' + months[0] + '-' + m[3]) : null;
}
