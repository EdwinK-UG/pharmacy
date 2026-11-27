import { describe, expect, it } from 'vitest';
import { baseQty, formatUgx, ugx } from './index.js';

describe('@dawa/core starter primitives', () => {
  it('accepts safe integer UGX and rejects floats', () => {
    expect(ugx(5000)).toBe(5000);
    expect(formatUgx(ugx(12500))).toBe('UGX 12,500');
    expect(() => ugx(12.5)).toThrow(RangeError);
    expect(() => ugx(Number.NaN)).toThrow(RangeError);
  });

  it('accepts safe integer BaseQty and rejects floats', () => {
    expect(baseQty(100)).toBe(100);
    expect(() => baseQty(1.5)).toThrow(RangeError);
  });
});
