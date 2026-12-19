import { describe, expect, it } from 'vitest';
import { localDateTimeToUtcMs } from './expiry.js';

/**
 * T27 PERF-2: the zone offset used by `localDateTimeToUtcMs` is remembered per hour. These checks
 * prove the answers are what the uncached code gave, minute by minute through daylight-saving
 * changes, half-hour and 45-minute zones, a skipped day and old zone changes. Synthetic only.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The code as it was before the memo (a fresh formatter, two offset passes, no cache). */
function reference(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): number | null {
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  if (Number.isNaN(guessUtc)) return null;
  const check = new Date(guessUtc);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') return guessUtc;
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, fmt);
  }
  const zoneFmt = fmt;
  const offsetAt = (ms: number): number => {
    const parts = zoneFmt.formatToParts(new Date(ms));
    let y = 0;
    let mo = 0;
    let d = 0;
    let h = 0;
    let mi = 0;
    let s = 0;
    for (const p of parts) {
      if (p.type === 'year') y = Number(p.value);
      else if (p.type === 'month') mo = Number(p.value);
      else if (p.type === 'day') d = Number(p.value);
      else if (p.type === 'hour') h = Number(p.value) % 24;
      else if (p.type === 'minute') mi = Number(p.value);
      else if (p.type === 'second') s = Number(p.value);
    }
    return Date.UTC(y, mo - 1, d, h, mi, s) - ms;
  };
  const off1 = offsetAt(guessUtc);
  const off2 = offsetAt(guessUtc - off1);
  return guessUtc - off2;
}

/** Days around which the zone's offset changes (a day before to a day after is covered). */
const CHANGES: Array<[string, Array<[number, number, number]>]> = [
  [
    'Africa/Kampala',
    [
      [1928, 7, 1],
      [1930, 1, 1],
      [1948, 1, 1],
      [1957, 1, 1],
      [2026, 12, 1],
    ],
  ],
  [
    'Europe/London',
    [
      [2026, 3, 29],
      [2026, 10, 25],
      [1996, 3, 31],
      [1968, 2, 18],
      [1971, 10, 31],
    ],
  ],
  [
    'America/New_York',
    [
      [2026, 3, 8],
      [2026, 11, 1],
      [2006, 4, 2],
      [2007, 3, 11],
    ],
  ],
  [
    'Australia/Lord_Howe',
    [
      [2026, 4, 5],
      [2026, 10, 4],
    ],
  ],
  [
    'Asia/Kathmandu',
    [
      [1985, 12, 31],
      [1986, 1, 1],
    ],
  ],
  [
    'America/St_Johns',
    [
      [2026, 3, 8],
      [2026, 11, 1],
    ],
  ],
  [
    'Pacific/Apia',
    [
      [2011, 12, 29],
      [2011, 12, 30],
      [2011, 12, 31],
      [2021, 4, 4],
    ],
  ],
  [
    'Europe/Moscow',
    [
      [2011, 3, 27],
      [2014, 10, 26],
    ],
  ],
  ['Asia/Kolkata', [[1945, 10, 15]]],
];

describe('localDateTimeToUtcMs with the per-hour offset memo (T27 PERF-2)', () => {
  it('gives exactly the uncached answer for every minute around each change', () => {
    let checked = 0;
    for (const [zone, days] of CHANGES) {
      for (const [y, m, d] of days) {
        for (let dd = d - 1; dd <= d + 1; dd++) {
          for (let h = 0; h < 24; h++) {
            for (let mi = 0; mi < 60; mi++) {
              for (const s of mi % 15 === 0 ? [0, 1, 29, 59] : [0]) {
                const want = reference(y, m, dd, h, mi, s, zone);
                const got = localDateTimeToUtcMs(y, m, dd, h, mi, s, zone);
                if (got !== want) {
                  throw new Error(
                    `${zone} ${String(y)}-${String(m)}-${String(dd)} ${String(h)}:${String(mi)}:${String(s)}: ${String(got)} != ${String(want)}`,
                  );
                }
                checked += 1;
              }
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(100_000);
  }, 60_000);

  it('gives exactly the uncached answer for random times from 1900 to 2100, in any order', () => {
    let a = 20261211;
    const rand = () => {
      a = (a * 1103515245 + 12345) >>> 0;
      return a / 4294967296;
    };
    const zones = CHANGES.map(([z]) => z);
    for (let i = 0; i < 20_000; i++) {
      const zone = zones[Math.floor(rand() * zones.length)] as string;
      const y = 1900 + Math.floor(rand() * 201);
      const m = 1 + Math.floor(rand() * 12);
      const d = 1 + Math.floor(rand() * 31); // invalid days give null both ways
      const h = Math.floor(rand() * 24);
      const mi = Math.floor(rand() * 60);
      const s = Math.floor(rand() * 60);
      expect(localDateTimeToUtcMs(y, m, d, h, mi, s, zone)).toBe(
        reference(y, m, d, h, mi, s, zone),
      );
    }
  });
});
