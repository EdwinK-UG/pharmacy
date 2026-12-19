import { describe, expect, it } from 'vitest';
import { parseWholeNumber } from './whole-number.js';

describe('whole numbers typed on the wholesale desk (R4-N2)', () => {
  it('reads the whole text, never just its first digits', () => {
    expect(parseWholeNumber('50000')).toBe(50000);
    expect(parseWholeNumber(' 12 ')).toBe(12);
    // parseInt read these as 1 and 2
    expect(parseWholeNumber('1e6')).toBe(1_000_000);
    expect(parseWholeNumber('2.5')).toBeNull();
    expect(parseWholeNumber('5,000')).toBeNull();
    expect(parseWholeNumber('12abc')).toBeNull();
  });

  it('refuses empty, negative, out-of-range and unsafe values', () => {
    expect(parseWholeNumber('')).toBeNull();
    expect(parseWholeNumber('   ')).toBeNull();
    expect(parseWholeNumber('-5')).toBeNull();
    expect(parseWholeNumber('0', { min: 1 })).toBeNull();
    expect(parseWholeNumber('366', { max: 365 })).toBeNull();
    expect(parseWholeNumber('365', { max: 365 })).toBe(365);
    expect(parseWholeNumber('9007199254740993')).toBeNull();
  });
});
