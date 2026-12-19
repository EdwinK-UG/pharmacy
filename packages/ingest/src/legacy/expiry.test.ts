import { describe, expect, it } from 'vitest';
import { localDateTimeToUtcIso, normalizeLegacyExpiry, parseStockDate } from './expiry.js';

describe('normalizeLegacyExpiry', () => {
  it('parses clean ISO and slash dates as exact calendar dates (including ±hh:mm offsets)', () => {
    expect(normalizeLegacyExpiry('2027-06-30')).toEqual({
      isoDate: '2027-06-30',
      repaired: false,
      note: null,
    });
    expect(normalizeLegacyExpiry('2027-3-5').isoDate).toBe('2027-03-05');
    expect(normalizeLegacyExpiry('2027-03-5').isoDate).toBe('2027-03-05');
    expect(normalizeLegacyExpiry('2027-3-15').isoDate).toBe('2027-03-15');
    expect(normalizeLegacyExpiry('2027/12/25').isoDate).toBe('2027-12-25');
    expect(normalizeLegacyExpiry('2027-06-30 00:00:00').isoDate).toBe('2027-06-30');
    expect(normalizeLegacyExpiry('2027-06-15T00:00:00+03:00')).toEqual({
      isoDate: '2027-06-15',
      repaired: false,
      note: null,
    });
  });

  it('expands month-only formats to the LAST day of the month (including leap years)', () => {
    expect(normalizeLegacyExpiry('2027-03')).toEqual({
      isoDate: '2027-03-31',
      repaired: false,
      note: null,
    });
    expect(normalizeLegacyExpiry('2027-4').isoDate).toBe('2027-04-30');
    expect(normalizeLegacyExpiry('03/2027').isoDate).toBe('2027-03-31');
    expect(normalizeLegacyExpiry('02/2028').isoDate).toBe('2028-02-29');
    expect(normalizeLegacyExpiry('2028-2').isoDate).toBe('2028-02-29');
    expect(normalizeLegacyExpiry('2027-2').isoDate).toBe('2027-02-28');
    expect(normalizeLegacyExpiry('04/27').isoDate).toBe('2027-04-30');
  });

  it('uses Uganda dd/mm/yyyy default and NEVER reads dd/mm as mm/dd', () => {
    expect(normalizeLegacyExpiry('03/04/2027')).toEqual({
      isoDate: '2027-04-03',
      repaired: false,
      note: null,
    });
    expect(normalizeLegacyExpiry('31/03/2027').isoDate).toBe('2027-03-31');
    expect(normalizeLegacyExpiry('03/04/27').isoDate).toBe('2027-04-03');
  });

  it('converts valid Excel date serials to exact dates, and monthOnly serials to month-end', () => {
    // Excel serial 46560 = 2027-06-22
    expect(normalizeLegacyExpiry(46560)).toEqual({
      isoDate: '2027-06-22',
      repaired: false,
      note: null,
    });
    // Excel serial 46539 = 2027-06-01 with monthOnly (mm/yyyy) -> 2027-06-30
    expect(normalizeLegacyExpiry(46539, { monthOnly: true })).toEqual({
      isoDate: '2027-06-30',
      repaired: false,
      note: null,
    });
    // Excel serial 46812 = 2028-02-29 (leap day)
    expect(normalizeLegacyExpiry(46812).isoDate).toBe('2028-02-29');
  });

  it('repairs obvious legacy junk and marks repaired=true with a plain note', () => {
    for (const [raw, expected] of [
      ['2027-05--15', '2027-05-15'],
      ['2027--07-20', '2027-07-20'],
      ['2027=11-10', '2027-11-10'],
      ['2027-10-12exp', '2027-10-12'],
      ['2027-06-15a', '2027-06-15'],
    ] as const) {
      const res = normalizeLegacyExpiry(raw);
      expect(res.isoDate, raw).toBe(expected);
      expect(res.repaired, raw).toBe(true);
      expect(res.note, raw).toContain(raw);
      expect(res.note, raw).toContain(expected);
    }
  });

  it('returns null for blank, year-only, impossible dates, out-of-range years, Excel errors, time-only, and negative serials', () => {
    const invalids: unknown[] = [
      '',
      '   ',
      null,
      undefined,
      '2027',
      '0000',
      '0000-00-00',
      '2027-13-01',
      '2027-02-30',
      '2027-02-29',
      '1999-12-31',
      '2101-01-01',
      '#VALUE!',
      '#N/A',
      '#REF!',
      '#DIV/0!',
      '12:30:00',
      '08:15',
      0,
      0.5,
      -693626,
      100,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ];
    for (const raw of invalids) {
      const res = normalizeLegacyExpiry(raw);
      expect(res.isoDate, String(raw)).toBeNull();
    }
  });
});

describe('parseStockDate & localDateTimeToUtcIso', () => {
  it('parses dd/mm/yy text dates with 20yy century', () => {
    expect(parseStockDate('02/12/26')).toBe('2026-12-02');
    expect(parseStockDate('15/06/26')).toBe('2026-06-15');
    expect(parseStockDate('31/01/2026')).toBe('2026-01-31');
    expect(parseStockDate('2026-12-02')).toBe('2026-12-02');
    expect(parseStockDate('#VALUE!')).toBeNull();
  });

  it('converts local Africa/Kampala (UTC+3) timestamps to UTC and rejects impossible dates', () => {
    expect(localDateTimeToUtcIso(2026, 12, 1, 18, 30, 0, 'Africa/Kampala')).toBe(
      '2026-12-01T15:30:00.000Z',
    );
    expect(localDateTimeToUtcIso(2026, 12, 1, 18, 30, 0, 'UTC')).toBe('2026-12-01T18:30:00.000Z');
    expect(localDateTimeToUtcIso(2026, 13, 1, 10, 0, 0, 'Africa/Kampala')).toBeNull();
    expect(localDateTimeToUtcIso(2026, 2, 30, 10, 0, 0, 'Africa/Kampala')).toBeNull();
  });
});

describe('normalizeLegacyExpiry: a month written as a word (review R5-S5)', () => {
  const iso = (raw: string) => normalizeLegacyExpiry(raw).isoDate;

  it('reads a day, a month name and a year as that date', () => {
    expect(iso('30 Jun 2027')).toBe('2027-06-30');
    expect(iso('30-JUN-27')).toBe('2027-06-30');
    expect(iso('1 September 2028')).toBe('2028-09-01');
    expect(iso('15/Sept/2027')).toBe('2027-09-15');
    expect(iso('3 feb. 2027')).toBe('2027-02-03');
  });

  it('reads a month name and a year as the last day of that month', () => {
    expect(iso('Jun-2027')).toBe('2027-06-30');
    expect(iso('JUN/27')).toBe('2027-06-30');
    expect(iso('June 2027')).toBe('2027-06-30');
    expect(iso('feb 2028')).toBe('2028-02-29');
    expect(iso('Dec.27')).toBe('2027-12-31');
  });

  it('is never a guess: an impossible day, an unknown word or a year out of range reads nothing', () => {
    expect(normalizeLegacyExpiry('31 Sep 2027')).toMatchObject({
      isoDate: null,
      reason: 'invalid_date',
    });
    expect(normalizeLegacyExpiry('Junk 2027')).toMatchObject({
      isoDate: null,
      reason: 'unparseable',
    });
    expect(normalizeLegacyExpiry('Jun 1999')).toMatchObject({
      isoDate: null,
      reason: 'out_of_range',
    });
    expect(normalizeLegacyExpiry('30 Jun 2027')).toMatchObject({ repaired: false, note: null });
  });
});
