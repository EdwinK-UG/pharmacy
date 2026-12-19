import { describe, expect, it } from 'vitest';
import { applyLineDiscount } from './line-discount.js';

/** Review R3-S11: the approved discount lands on the line it was asked for. */

const line = (lineKey: string, qty: number, unitPriceUgx: number) => ({
  lineKey,
  qty,
  unitPriceUgx,
  discountUgx: 0,
  discountReason: null,
});

describe('applyLineDiscount', () => {
  it('finds the line by its key, even after the lines moved while the PIN was asked', () => {
    const asked = [line('a', 1, 2500), line('b', 2, 8500)];
    // During the dialog a regroup put a new line in front of "b": "b" is now third.
    const now = [line('a', 1, 2500), line('a2', 1, 2500), line('b', 2, 8500)];
    const askedIndex = asked.findIndex((l) => l.lineKey === 'b');
    expect(askedIndex).toBe(1);
    const out = applyLineDiscount(now, 'b', 1000, 'loyal customer');
    expect(out?.map((l) => [l.lineKey, l.discountUgx, l.discountReason])).toEqual([
      ['a', 0, null],
      ['a2', 0, null],
      ['b', 1000, 'loyal customer'],
    ]);
  });

  it('caps the discount at the line as it is now', () => {
    const out = applyLineDiscount([line('a', 1, 2500)], 'a', 9000, 'r');
    expect(out?.[0]?.discountUgx).toBe(2500);
  });

  it('says so (null) when the line is no longer in the cart', () => {
    expect(applyLineDiscount([line('a', 1, 2500)], 'gone', 500, 'r')).toBeNull();
  });
});
