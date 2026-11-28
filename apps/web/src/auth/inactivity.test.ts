import { describe, expect, it } from 'vitest';
import { isIdleTooLong } from './inactivity.js';

describe('isIdleTooLong', () => {
  it('locks exactly at the configured number of idle minutes', () => {
    const t0 = 1_000_000;
    expect(isIdleTooLong(t0, t0 + 4 * 60_000 + 59_999, 5)).toBe(false);
    expect(isIdleTooLong(t0, t0 + 5 * 60_000, 5)).toBe(true);
    expect(isIdleTooLong(t0, t0 + 60 * 60_000, 5)).toBe(true);
  });
  it('never locks on a nonsense setting', () => {
    expect(isIdleTooLong(0, 10 ** 12, 0)).toBe(false);
    expect(isIdleTooLong(0, 10 ** 12, Number.NaN)).toBe(false);
  });
});
