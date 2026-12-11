/**
 * A whole number typed into a box (UGX, a quantity, days, months). Review R4-N2: `parseInt` reads
 * "1e6" as 1 and "2.5" as 2 without a word, so a typo became a different price. This reads the
 * whole text the way `Number` does and accepts it only when it is a whole number in range;
 * anything else is `null`, and the screen says so instead of quietly changing the number.
 * Empty text is `null` too: the caller decides what an empty box means.
 */
export function parseWholeNumber(
  text: string,
  range: { min?: number; max?: number } = {},
): number | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) return null;
  if (n < (range.min ?? 0) || n > (range.max ?? Number.MAX_SAFE_INTEGER)) return null;
  return n;
}
