import { it, expect } from 'vitest';
import { packTotal } from './pack-total.js';
it('converts only the selected size and adds loose units once', () => {
  expect(packTotal('3', 100, '10')).toBe(310);
  expect(packTotal('3', 10, '')).toBe(30);
  expect(packTotal('0', 100, '10')).toBe(10);
});
it('does not turn a missing count, bad pack size or unsafe number into a balance', () => {
  for (const bad of ['', '-1', '1.5', '2e2', '9007199254740991'])
    expect(packTotal(bad, 100, '')).toBeNaN();
  expect(packTotal('2', 0, '')).toBeNaN();
  expect(packTotal('2', 100, '-1')).toBeNaN();
});
