import { describe, expect, it } from 'vitest';
import {
  cleanBatchCell,
  expiryNeededRepair,
  normalizeExpiry,
  normalizeUgxCell,
  repairBatchToken,
} from './normalizers.js';
import { parseQty, repairRow, splitQtyBatch } from './layout.js';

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

describe('review of #53 (round 2)', () => {
  it('a leading I or l is a one, a leading minus is not an amount', () => {
    expect(normalizeUgxCell('I,500')).toBe(1500);
    expect(normalizeUgxCell('l,500')).toBe(1500);
    expect(normalizeUgxCell('-5,000')).toBeNull();
  });
  it('no repair of a discounted row', () => {
    expect(repairRow(11, 2000, 20000)).toBeNull();
    expect(repairRow(10, 1500, 14000)).toBeNull();
  });
});

describe('review of #53', () => {
  it('border marks are not digits', () => {
    for (const raw of ['92,000.00|', '92,000.00 I', '|92,000', '5,000 l'])
      expect(normalizeUgxCell(raw)).toBe(
        Number.parseInt(
          raw
            .replace(/[^0-9.,]/g, '')
            .replace(/\.00$/, '')
            .replace(/[,.]/g, ''),
          10,
        ),
      );
  });
  it('rounds the fraction the same way everywhere', () => {
    expect(normalizeUgxCell('92.5')).toBe(93);
    expect(normalizeUgxCell('1,500.50')).toBe(1501);
    expect(normalizeUgxCell('1500.50')).toBe(1501);
  });
  it('never overwrites a discounted amount or a single-digit qty', () => {
    expect(repairRow(7, 9200, 64000)).toBeNull();
    expect(repairRow(3, 2000, 5000)).toBeNull();
    expect(repairRow(2, 9200, 9200)).toBeNull();
  });
  it('a clamped expiry day is flagged', () => {
    expect(expiryNeededRepair('31-Sep-28')).toBe(true);
    expect(expiryNeededRepair('30-Sep-28')).toBe(false);
  });
  it('a batch digit next to the end is not repaired', () => {
    expect(repairBatchToken('1S23').repaired).toBe(false);
  });
});

describe('splitQtyBatch', () => {
  it.each([
    ['20 PktA9AAA999', '', '20 Pkt', 'A9AAA999'],
    ['3 Pkt 999999', '', '3 Pkt', '999999'],
    ['20 Pk1AB12345', '', '20 Pk1', 'AB12345'],
    ['5 Pkt', 'KL2305A', '5 Pkt', 'KL2305A'],
    ['5 Pkt', '', '5 Pkt', ''],
    ['', '20 PktA9AAA999', '20 Pkt', 'A9AAA999'],
    ['20 Pkt', 'PktA9AAA999', '20 Pkt', 'A9AAA999'],
    ['10x10', 'KL2305A', '10x10', 'KL2305A'],
    ['', '10PC123', '', '10PC123'],
    ['', '12PK1234', '', '12PK1234'],
    ['', 'PK12345', '', 'PK12345'],
    ['', 'PKI2301', '', 'PKI2301'],
    ['5 Pkt', 'PKT2024', '5 Pkt', 'PKT2024'],
    ['20 PKTS B2301', '', '20 PKTS', 'B2301'],
    ['2 BTLS 12345', '', '2 BTLS', '12345'],
    ['3 Pkt 230045T', '', '3 Pkt', '230045T'],
    ['20 PktSB2301', '', '20 Pkt', 'SB2301'],
    ['20 PKTSA123', '', '20 PKT', 'SA123'],
    ['5 Pkt 10TAB', '', '5 Pkt 10TAB', ''],
    ['', '5 Pkt 10TAB', '', '5 Pkt 10TAB'],
    ['1 Btl 30CAP', '', '1 Btl 30CAP', ''],
    ['1 Btl 60mlx1', '', '1 Btl 60mlx1', ''],
    ['1 Btl 5LTR', '', '1 Btl 5LTR', ''],
    ['1 Pkt 30049099', '', '1 Pkt 30049099', ''],
    ['5 Pkt', 'PktsA123', '5 Pkt', 'A123'],
    ['1 Btl 100ml', '', '1 Btl 100ml', ''],
    ['5 Vial 30ml', '', '5 Vial 30ml', ''],
    ['1 Pcs 15gm', '', '1 Pcs 15gm', ''],
    ['5 Pkt 1x10x10', '', '5 Pkt 1x10x10', ''],
    ['2 Box 1000', '', '2 Box 1000', ''],
    ['', '5 Pkt 10x10', '', '5 Pkt 10x10'],
    ['', '1 Pkt 100', '', '1 Pkt 100'],
    ['5 Pkt', 'Pkt 10x10', '5 Pkt', 'Pkt 10x10'],
    ['', '20 pkt A123', '20 pkt', 'A123'],
    ['10 Nos', 'Pkt-123', '10 Nos', 'Pkt-123'],
    ['5 Pkt 10x10', '', '5 Pkt 10x10', ''],
    ['1 Box 100s', '', '1 Box 100s', ''],
    ['10 Tabs 100', '', '10 Tabs 100', ''],
    ['', '20 PktA9AAA999', '20 Pkt', 'A9AAA999'],
  ])('%s | %s', (q, b, wantQ, wantB) => {
    expect(splitQtyBatch(q, b)).toEqual({ qty: wantQ, batch: wantB });
  });
});

describe('qty with trailing pack text', () => {
  it.each([
    ['5 Pkt 10x10', 5],
    ['1 Box 100s', 1],
    ['10 Tabs 100', 10],
    ['1 Btl 100ml', 1],
  ])('%s', (raw, want) => expect(parseQty(raw).qty).toBe(want));
});

describe('real batches are kept by cleanBatchCell', () => {
  it.each([
    '1234T',
    '12345G',
    '230045T',
    '23045S',
    '24001G',
    '230512L',
    '2305A',
    '10T1234',
    '5L2024',
  ])('%s', (b) => expect(cleanBatchCell(b).value).toBe(b));
  it.each(['100ml', '1000s', '10TAB', '30CAP'])('%s is pack text', (b) =>
    expect(cleanBatchCell(b).value).toBe(''),
  );
});
