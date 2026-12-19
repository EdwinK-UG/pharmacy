import { describe, expect, it } from 'vitest';
import { isWholePacks } from './wholesale-guards.js';

/** Plain search over every count of the first size, then the rest: slow, but obviously right. */
function bySearch(total: number, sizes: readonly number[]): boolean {
  const [first, ...rest] = sizes;
  if (first === undefined) return total === 0;
  for (let used = 0; used * first <= total; used++) {
    if (bySearch(total - used * first, rest)) return true;
  }
  return false;
}

describe('isWholePacks (PR #166 review 3)', () => {
  it('finds sums of whole packs of sizes that do not divide each other', () => {
    expect(isWholePacks(130, [30, 100])).toBe(true);
    expect(isWholePacks(100, [30, 100])).toBe(true);
    expect(isWholePacks(160, [30, 100])).toBe(true);
    expect(isWholePacks(129, [30, 100])).toBe(false);
    expect(isWholePacks(70, [30, 100])).toBe(false);
    expect(isWholePacks(170, [30, 100])).toBe(false);
    expect(isWholePacks(99, [10, 100])).toBe(false);
    expect(isWholePacks(90, [10, 100])).toBe(true);
    expect(isWholePacks(0, [30])).toBe(true);
    expect(isWholePacks(5, [])).toBe(false);
  });

  it('agrees with a plain search for every total up to 1,000 and several pack sets', () => {
    const sets = [[10], [10, 100], [30, 100], [12, 30, 100], [7, 20], [6, 9, 20], [24, 36], [50]];
    for (const sizes of sets) {
      for (let total = 0; total <= 1000; total++) {
        expect([sizes, total, isWholePacks(total, sizes)]).toEqual([
          sizes,
          total,
          bySearch(total, sizes),
        ]);
      }
    }
  });

  it('is bounded by the pack sizes, not by the quantity', () => {
    // A table as long as these totals could not even be made; these answer at once.
    expect(isWholePacks(3_000_000_000, [30, 100])).toBe(true);
    expect(isWholePacks(3_000_000_001, [30, 100])).toBe(false);
    expect(isWholePacks(999_999_970, [997, 1000])).toBe(true);
  });
});
