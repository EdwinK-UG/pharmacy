import { describe, expect, it } from 'vitest';
import {
  MAX_UNIT_PRICE_UGX,
  parseCostUgx,
  parseMoneyUgx,
  parseQuantityInt,
  parseSellPriceUgx,
  parseWholesalePriceUgx,
  weightedAverageCostUgx,
} from './money.js';

describe('money & quantity normalisers', () => {
  it('rounds fractional UGX with Math.round (never Math.floor)', () => {
    expect(parseMoneyUgx(316.6666).value).toBe(317);
    expect(parseMoneyUgx(316.5).value).toBe(317);
    expect(parseMoneyUgx(316.4999).value).toBe(316);
    expect(parseMoneyUgx('2785.714285714286').value).toBe(2786);
  });

  it('parses Ugandan currency formatting with commas, spaces, UGX, and /=', () => {
    expect(parseMoneyUgx('12,500/=').value).toBe(12500);
    expect(parseMoneyUgx('UGX 1,250.60').value).toBe(1251);
    expect(parseMoneyUgx('USh 5 000/-').value).toBe(5000);
    expect(parseMoneyUgx('4,000 UGX').value).toBe(4000);
  });

  it('rejects non-numeric, NaN, Infinity, negative, Excel errors, and huge unit prices', () => {
    expect(parseSellPriceUgx('')).toEqual({ priceUgx: null, issue: 'missing' });
    expect(parseSellPriceUgx('0')).toEqual({ priceUgx: null, issue: 'zero' });
    expect(parseSellPriceUgx('N/A')).toEqual({ priceUgx: null, issue: 'non_numeric' });
    expect(parseSellPriceUgx('#VALUE!')).toEqual({ priceUgx: null, issue: 'non_numeric' });
    expect(parseSellPriceUgx(Number.NaN)).toEqual({ priceUgx: null, issue: 'non_numeric' });
    expect(parseSellPriceUgx(Number.POSITIVE_INFINITY)).toEqual({
      priceUgx: null,
      issue: 'non_numeric',
    });
    expect(parseSellPriceUgx(-500)).toEqual({ priceUgx: null, issue: 'negative' });
    expect(parseSellPriceUgx(MAX_UNIT_PRICE_UGX + 1)).toEqual({
      priceUgx: null,
      issue: 'too_high',
    });
    expect(parseSellPriceUgx(MAX_UNIT_PRICE_UGX)).toEqual({
      priceUgx: MAX_UNIT_PRICE_UGX,
      issue: null,
    });
  });

  it('allows zero / missing cost as 0 (unknown cost in opening count)', () => {
    expect(parseCostUgx('')).toEqual({ costUgx: 0, exactCost: 0, missing: true });
    expect(parseCostUgx(0)).toEqual({ costUgx: 0, exactCost: 0, missing: true });
    expect(parseCostUgx('316.6666')).toEqual({
      costUgx: 317,
      exactCost: 316.6666,
      missing: false,
    });
    expect(parseWholesalePriceUgx(0)).toBeNull();
    expect(parseWholesalePriceUgx(2400)).toBe(2400);
  });

  it('computes quantity-weighted average cost and rounds with Math.round', () => {
    // 25 * 316.6666 + 15 * 400 = 7916.665 + 6000 = 13916.665 / 40 = 347.916625 -> 348
    const merged = weightedAverageCostUgx([
      { quantity: 25, exactCost: 316.6666 },
      { quantity: 15, exactCost: 400 },
    ]);
    expect(merged.costUgx).toBe(348);
    expect(merged.totalExact).toBeCloseTo(13916.665, 3);
  });

  it('preserves negative quantities so negative stock is detected instead of clamped', () => {
    expect(parseQuantityInt('-12')).toBe(-12);
    expect(parseQuantityInt(-4)).toBe(-4);
    expect(parseQuantityInt('0')).toBe(0);
    expect(parseQuantityInt('1,250')).toBe(1250);
    expect(parseQuantityInt('#VALUE!')).toBeNull();
    expect(parseQuantityInt('')).toBeNull();
  });
});
