import { describe, expect, it } from 'vitest';
import {
  cleanBatchCell,
  normalizeExpiry,
  normalizeExpiryYearMonth,
  normalizeInvoiceDate,
} from './normalizers.js';

describe('expiry formats from invoice photos', () => {
  it.each([
    ['30-Sep-27', '2027-09-30'],
    ['30-SEP-27', '2027-09-30'],
    ['3-sep-2027', '2027-09-03'],
    ['30 Sep 27', '2027-09-30'],
    ['30 - Sep - 27', '2027-09-30'],
    ['30-Se p-27', null],
    ['09/27', '2027-09-30'],
    ['9/27', '2027-09-30'],
    ['09/2027', '2027-09-30'],
    ['SEP-2027', '2027-09-30'],
    ['Sep 2027', '2027-09-30'],
    ['SEPT-27', '2027-09-30'],
    ['September 2027', '2027-09-30'],
    ['Sep\'27', '2027-09-30'],
    ['SEP27', '2027-09-30'],
    ['EXP: 02/2028', '2028-02-29'],
    ['EXP 03.2028', '2028-03-31'],
    ['2028-03', '2028-03-31'],
    ['O9/2027', '2027-09-30'],
    ['3O-Sep-27', '2027-09-30'],
    ['3l-Dec-26', '2026-12-31'],
    ['-30-Sep-27-', '2027-09-30'],
    ['', null],
    ['garbage', null],
    ['13/27', null],
  ])('%s -> %s', (raw, iso) => {
    expect(normalizeExpiry(raw)).toBe(iso);
  });

  it('gives the year-month', () => {
    expect(normalizeExpiryYearMonth('30-Sep-27')).toBe('2027-09');
    expect(normalizeExpiryYearMonth('nope')).toBeNull();
  });
});

describe('cleanBatchCell', () => {
  it('keeps a plain batch', () => {
    expect(cleanBatchCell('AB1234')).toEqual({ value: 'AB1234', struck: false, empty: false });
  });
  it('drops strike-through runs glued to the batch', () => {
    const r = cleanBatchCell('---AB1234---');
    expect(r.value).toBe('AB1234');
    expect(r.struck).toBe(true);
  });
  it('drops tick marks next to the batch', () => {
    expect(cleanBatchCell('V AB1234').value).toBe('AB1234');
    expect(cleanBatchCell('AB1234 /').value).toBe('AB1234');
    expect(cleanBatchCell('| AB1234').value).toBe('AB1234');
  });
  it('is empty for a cell that is only pen marks', () => {
    for (const raw of ['~~~~', '-----', '___', '= = =', '/', 'V', '|', '']) {
      const r = cleanBatchCell(raw);
      expect(r.value).toBe('');
      expect(r.empty).toBe(true);
    }
  });
  it('flags a struck-through cell but keeps what is readable', () => {
    const r = cleanBatchCell('B2201 ~~~~~');
    expect(r.value).toBe('B2201');
    expect(r.struck).toBe(true);
  });
  it('keeps internal separators of a real batch', () => {
    expect(cleanBatchCell('AB-22/A1').value).toBe('AB-22/A1');
  });
  it('does not turn a short word into a batch', () => {
    expect(cleanBatchCell('Nil').value).toBe('');
  });
});

describe('month tokens misread by OCR', () => {
  it.each([
    ['04-0ct-27', '2027-10-04'],
    ['04-Oet-27', '2027-10-04'],
    ['12-N0v-28', '2028-11-12'],
    ['12-5ep-28', '2028-09-12'],
    ['0CT-2027', '2027-10-31'],
  ])('%s -> %s', (raw, iso) => {
    expect(normalizeExpiry(raw)).toBe(iso);
  });
  it('reads a header date with the same slips', () => {
    expect(normalizeInvoiceDate('23-0ct-2026')).toBe('2026-10-23');
    expect(normalizeInvoiceDate('23-Oct-2026')).toBe('2026-10-23');
    expect(normalizeInvoiceDate('23-Xyz-2026')).toBeNull();
  });
});
