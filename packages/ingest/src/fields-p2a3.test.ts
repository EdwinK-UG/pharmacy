import { describe, expect, it } from 'vitest';
import {
  cleanBatchCell,
  normalizeExpiry,
  normalizeUgxCell,
  repairBatchToken,
} from './normalizers.js';
import { parseQty, repairRow } from './layout.js';

describe('amount cells', () => {
  it.each([
    ['92,000.00', 92000],
    ['92.000.00', 92000],
    ["92'000.00", 92000],
    ['92’000.00', 92000],
    ['9O,OOO.OO', 92000 - 2000],
    ['92 000.00', 92000],
    ['92.000', 92000],
    ['92,000', 92000],
    ['1,234,500.00', 1234500],
    ['1.234.500', 1234500],
    ['450', 450],
    ['92000.OO', 92000],
  ])('%s', (raw, want) => {
    const got = normalizeUgxCell(raw);
    if (raw === '9O,OOO.OO') expect(got).toBe(90000);
    else expect(got).toBe(want);
  });
  it('rejects text', () => expect(normalizeUgxCell('Pkt')).toBeNull());
});

describe('expiry slips', () => {
  it.each([
    ['31-May-28', '2028-05-31'],
    ['31-Mav-28', '2028-05-31'],
    ['31-Jui-28', '2028-07-31'],
    ['30-Jun-28', '2028-06-30'],
    ['31-0ct-28', '2028-10-31'],
    ['31-Sep-28', '2028-09-30'],
    ['Mav-28', '2028-05-31'],
  ])('%s', (raw, want) => expect(normalizeExpiry(raw)).toBe(want));
});

describe('batch repair', () => {
  it('fixes a letter inside a digit run only', () => {
    expect(repairBatchToken('AA99O9999A')).toEqual({ value: 'AA9909999A', repaired: true });
    expect(repairBatchToken('AA9999999A').repaired).toBe(false);
    expect(repairBatchToken('BO12').repaired).toBe(false);
  });
  it('flags the cell', () => {
    expect(cleanBatchCell('AA99O9999A').repaired).toBe(true);
    expect(cleanBatchCell('AA9999999A').repaired).toBeUndefined();
  });
});

describe('row repair', () => {
  it('repairs one bad field within one digit', () => {
    expect(repairRow(10, 9200, 92000)).toBeNull();
    expect(repairRow(7, 9200, 64900)).toEqual({ field: 'lineTotalUgx', value: 64400 });
    expect(repairRow(10, 9200, 92800)).toBeNull();
  });
  it('does not invent when far off', () => {
    expect(repairRow(10, 9200, 55)).toBeNull();
  });
});

describe('qty cell', () => {
  it.each([
    ['5 Pkt', 5],
    ['12Pkt', 12],
    ['O5 Pkt', 5],
    ['10x10 5 Pkt', 5],
    ['5 Pkt 10x10', 5],
    ['10 x 10', 0],
    ['24', 24],
  ])('%s', (raw, want) => expect(parseQty(raw).qty).toBe(want));
  it('keeps 10+2 as invoiced and free', () =>
    expect(parseQty('10+2')).toEqual({ qty: 10, free: 2 }));
});
