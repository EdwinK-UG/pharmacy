import { isExcelErrorText } from './money.js';

/**
 * Expiry date normalisation for legacy move-in files (SQL dumps & spreadsheets).
 *
 * Rules (section 4.2, 4.3, 5.3):
 * - `YYYY-MM-DD`, `YYYY-M-D`, `YYYY-MM-D`, `YYYY-M-DD`, `YYYY/MM/DD` -> exact real calendar date.
 * - `YYYY-MM`, `YYYY-M`, `MM/YYYY`, `M/YYYY` -> last day of that month (leap years handled).
 * - `dd/mm/yyyy` (Uganda default — NEVER mm/dd) -> exact real calendar date.
 * - A month as a word: `30 Jun 2027`, `30-JUN-27` -> that date; `Jun-2027`, `JUN/27`,
 *   `June 2027` -> last day of that month.
 * - Excel date serial -> exact date (do NOT move to month end); serial <= 0 or time-only (< 1) or
 *   year < 2000 or > 2100 -> null.
 * - Repairable junk (`YYYY-MM--DD`, `YYYY--MM-DD`, `YYYY=MM-DD`, extra trailing text after a valid
 *   date) -> repaired date + `repaired: true` + human-readable note.
 * - `YYYY` alone, blank, impossible calendar dates (month 13, Feb 30), `0000-...`, years outside
 *   2000..2100, Excel errors (`#VALUE!`, `#N/A`, etc.), time-only strings -> null.
 */

export const MIN_EXPIRY_YEAR = 2000;
export const MAX_EXPIRY_YEAR = 2100;

export type ExpiryNullReason =
  | 'blank'
  | 'excel_error'
  | 'time_only'
  | 'out_of_range'
  | 'year_only'
  | 'invalid_date'
  | 'unparseable';

export interface LegacyExpiryResult {
  isoDate: string | null;
  repaired: boolean;
  note: string | null;
  reason?: ExpiryNullReason;
}

export function daysInMonthUtc(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function formatValidDate(year: number, month: number, day: number): string | null {
  if (year < MIN_EXPIRY_YEAR || year > MAX_EXPIRY_YEAR) return null;
  if (month < 1 || month > 12) return null;
  const maxDay = daysInMonthUtc(year, month);
  if (day < 1 || day > maxDay) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function formatMonthEnd(year: number, month: number): string | null {
  if (year < MIN_EXPIRY_YEAR || year > MAX_EXPIRY_YEAR) return null;
  if (month < 1 || month > 12) return null;
  return formatValidDate(year, month, daysInMonthUtc(year, month));
}

/** English month names and their usual short forms, as hand-kept sheets write them. */
const MONTHS: Record<string, number> = {
  JAN: 1,
  JANUARY: 1,
  FEB: 2,
  FEBRUARY: 2,
  MAR: 3,
  MARCH: 3,
  APR: 4,
  APRIL: 4,
  MAY: 5,
  JUN: 6,
  JUNE: 6,
  JUL: 7,
  JULY: 7,
  AUG: 8,
  AUGUST: 8,
  SEP: 9,
  SEPT: 9,
  SEPTEMBER: 9,
  OCT: 10,
  OCTOBER: 10,
  NOV: 11,
  NOVEMBER: 11,
  DEC: 12,
  DECEMBER: 12,
};

function monthOf(name: string): number | null {
  return MONTHS[name.toUpperCase().replace(/\.$/, '')] ?? null;
}

function makeRepaired(rawDisplay: string, isoDate: string): LegacyExpiryResult {
  return {
    isoDate,
    repaired: true,
    note: `Expiry was written oddly in the old system: ${rawDisplay} → ${isoDate}`,
  };
}

/**
 * Converts an Excel 1900-system date serial to `{ year, month, day }`.
 * Serial 1 = 1900-01-01; Excel's Lotus 1-2-3 leap-year bug treats 1900-02-29 as serial 60,
 * so for serials >= 60 (all modern dates), `Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400_000`
 * yields the exact calendar date.
 */
export function excelSerialToDateParts(serial: number): {
  year: number;
  month: number;
  day: number;
} | null {
  if (!Number.isFinite(serial) || serial < 1) return null;
  const wholeDays = Math.floor(serial);
  // Adjust for Excel's non-existent 1900-02-29 (serial 60).
  const epochMs = Date.UTC(1899, 11, 30);
  const adjustedDays = wholeDays < 60 ? wholeDays + 1 : wholeDays;
  const d = new Date(epochMs + adjustedDays * 86_400_000);
  if (Number.isNaN(d.getTime())) return null;
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

export interface NormalizeExpiryOptions {
  /** True when the Excel cell's number format displays only month & year (e.g. `mm/yyyy`). */
  monthOnly?: boolean;
}

export function normalizeLegacyExpiry(
  raw: unknown,
  options?: NormalizeExpiryOptions,
): LegacyExpiryResult {
  if (raw === null || raw === undefined) {
    return { isoDate: null, repaired: false, note: null, reason: 'blank' };
  }

  // Excel numeric date serial (or time-only fraction / negative serial).
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return { isoDate: null, repaired: false, note: null, reason: 'unparseable' };
    }
    if (raw >= 0 && raw < 1) {
      return { isoDate: null, repaired: false, note: null, reason: 'time_only' };
    }
    if (raw < 0) {
      return { isoDate: null, repaired: false, note: null, reason: 'out_of_range' };
    }
    const parts = excelSerialToDateParts(raw);
    if (!parts) {
      return { isoDate: null, repaired: false, note: null, reason: 'out_of_range' };
    }
    const iso = options?.monthOnly
      ? formatMonthEnd(parts.year, parts.month)
      : formatValidDate(parts.year, parts.month, parts.day);
    if (!iso) {
      return { isoDate: null, repaired: false, note: null, reason: 'out_of_range' };
    }
    return { isoDate: iso, repaired: false, note: null };
  }

  // JS Date object (e.g. if a caller passed a Date).
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) {
      return { isoDate: null, repaired: false, note: null, reason: 'invalid_date' };
    }
    const iso = options?.monthOnly
      ? formatMonthEnd(raw.getUTCFullYear(), raw.getUTCMonth() + 1)
      : formatValidDate(raw.getUTCFullYear(), raw.getUTCMonth() + 1, raw.getUTCDate());
    if (!iso) {
      return { isoDate: null, repaired: false, note: null, reason: 'out_of_range' };
    }
    return { isoDate: iso, repaired: false, note: null };
  }

  if (typeof raw !== 'string') {
    return { isoDate: null, repaired: false, note: null, reason: 'unparseable' };
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { isoDate: null, repaired: false, note: null, reason: 'blank' };
  }
  if (isExcelErrorText(trimmed)) {
    return { isoDate: null, repaired: false, note: null, reason: 'excel_error' };
  }
  // Time-only string (e.g. "12:30", "08:00:00", "12:30 AM").
  if (/^\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?$/i.test(trimmed)) {
    return { isoDate: null, repaired: false, note: null, reason: 'time_only' };
  }
  // Year alone (e.g. "2027" or "0000").
  if (/^\d{4}$/.test(trimmed)) {
    return { isoDate: null, repaired: false, note: null, reason: 'year_only' };
  }

  // 1. Clean YYYY-MM-DD / YYYY-M-D / YYYY/MM/DD (with optional clean ISO time + Z or ±hh:mm offset).
  const ymdClean =
    /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      trimmed,
    );
  if (ymdClean) {
    const year = Number(ymdClean[1]);
    const month = Number(ymdClean[3]);
    const day = Number(ymdClean[4]);
    if (year < MIN_EXPIRY_YEAR || year > MAX_EXPIRY_YEAR) {
      return { isoDate: null, repaired: false, note: null, reason: 'out_of_range' };
    }
    const iso = formatValidDate(year, month, day);
    if (!iso) {
      return { isoDate: null, repaired: false, note: null, reason: 'invalid_date' };
    }
    return { isoDate: iso, repaired: false, note: null };
  }

  // 2. Clean YYYY-MM / YYYY-M / YYYY/MM / YYYY/M -> end of month.
  const ymClean = /^(\d{4})[-/](\d{1,2})$/.exec(trimmed);
  if (ymClean) {
    const year = Number(ymClean[1]);
    const month = Number(ymClean[2]);
    if (year < MIN_EXPIRY_YEAR || year > MAX_EXPIRY_YEAR) {
      return { isoDate: null, repaired: false, note: null, reason: 'out_of_range' };
    }
    const iso = formatMonthEnd(year, month);
    if (!iso) {
      return { isoDate: null, repaired: false, note: null, reason: 'invalid_date' };
    }
    return { isoDate: iso, repaired: false, note: null };
  }

  // 3. Clean DD/MM/YYYY, D/M/YYYY, DD-MM-YYYY, DD.MM.YYYY (Uganda default: ALWAYS dd/mm!).
  const dmyClean = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4})$/.exec(trimmed);
  if (dmyClean) {
    const day = Number(dmyClean[1]);
    const month = Number(dmyClean[3]);
    const year = Number(dmyClean[4]);
    if (year < MIN_EXPIRY_YEAR || year > MAX_EXPIRY_YEAR) {
      return { isoDate: null, repaired: false, note: null, reason: 'out_of_range' };
    }
    const iso = formatValidDate(year, month, day);
    if (!iso) {
      return { isoDate: null, repaired: false, note: null, reason: 'invalid_date' };
    }
    return { isoDate: iso, repaired: false, note: null };
  }

  // 4. Clean DD/MM/YY (2-digit year -> 20yy, Uganda default: dd/mm).
  const dmyShort = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{2})$/.exec(trimmed);
  if (dmyShort) {
    const day = Number(dmyShort[1]);
    const month = Number(dmyShort[3]);
    const year = 2000 + Number(dmyShort[4]);
    const iso = formatValidDate(year, month, day);
    if (!iso) {
      return { isoDate: null, repaired: false, note: null, reason: 'invalid_date' };
    }
    return { isoDate: iso, repaired: false, note: null };
  }

  // 5. Clean MM/YYYY, M/YYYY, MM-YYYY -> end of month.
  const myClean = /^(\d{1,2})[-/.](\d{4})$/.exec(trimmed);
  if (myClean) {
    const month = Number(myClean[1]);
    const year = Number(myClean[2]);
    if (year < MIN_EXPIRY_YEAR || year > MAX_EXPIRY_YEAR) {
      return { isoDate: null, repaired: false, note: null, reason: 'out_of_range' };
    }
    const iso = formatMonthEnd(year, month);
    if (!iso) {
      return { isoDate: null, repaired: false, note: null, reason: 'invalid_date' };
    }
    return { isoDate: iso, repaired: false, note: null };
  }

  // 6. Clean MM/YY -> end of month in 20yy.
  const myShort = /^(\d{1,2})[-/.](\d{2})$/.exec(trimmed);
  if (myShort) {
    const month = Number(myShort[1]);
    const year = 2000 + Number(myShort[2]);
    const iso = formatMonthEnd(year, month);
    if (!iso) {
      return { isoDate: null, repaired: false, note: null, reason: 'invalid_date' };
    }
    return { isoDate: iso, repaired: false, note: null };
  }

  // 7. A month written as a word (review R5-S5): `30 Jun 2027`, `30-JUN-27` -> that day;
  //    `Jun-2027`, `JUN/27`, `June 2027` -> end of month. Two-digit years are 20yy.
  const dMonY = /^(\d{1,2})[-/.\s]+([A-Za-z]{3,9}\.?)[-/.\s]+(\d{4}|\d{2})$/.exec(trimmed);
  const monY = dMonY ? null : /^([A-Za-z]{3,9}\.?)[-/.\s]+(\d{4}|\d{2})$/.exec(trimmed);
  const named = dMonY
    ? { day: Number(dMonY[1]), month: monthOf(dMonY[2] ?? ''), yearText: dMonY[3] ?? '' }
    : monY
      ? { day: null, month: monthOf(monY[1] ?? ''), yearText: monY[2] ?? '' }
      : null;
  if (named?.month) {
    const year =
      named.yearText.length === 2 ? 2000 + Number(named.yearText) : Number(named.yearText);
    if (year < MIN_EXPIRY_YEAR || year > MAX_EXPIRY_YEAR) {
      return { isoDate: null, repaired: false, note: null, reason: 'out_of_range' };
    }
    const iso =
      named.day === null
        ? formatMonthEnd(year, named.month)
        : formatValidDate(year, named.month, named.day);
    if (!iso) {
      return { isoDate: null, repaired: false, note: null, reason: 'invalid_date' };
    }
    return { isoDate: iso, repaired: false, note: null };
  }

  // 8. Repairable junk with one obvious fix:
  //    - `YYYY-MM--DD`, `YYYY--MM-DD`, `YYYY=MM-DD`, `YYYY-MM=DD`, mixed separators,
  //      and/or extra trailing letter suffix / text after a valid date (e.g. `2027-06-15a`,
  //      `2027-06-15 exp`).
  const ymdJunk = /^(\d{4})\s*[-/=]+\s*(\d{1,2})\s*[-/=]+\s*(\d{1,2})(?:\s*[a-zA-Z].*)?$/.exec(
    trimmed,
  );
  if (ymdJunk) {
    const year = Number(ymdJunk[1]);
    const month = Number(ymdJunk[2]);
    const day = Number(ymdJunk[3]);
    if (year < MIN_EXPIRY_YEAR || year > MAX_EXPIRY_YEAR) {
      return { isoDate: null, repaired: false, note: null, reason: 'out_of_range' };
    }
    const iso = formatValidDate(year, month, day);
    if (!iso) {
      return { isoDate: null, repaired: false, note: null, reason: 'invalid_date' };
    }
    return makeRepaired(trimmed, iso);
  }

  // Repairable YYYY-MM with doubled/odd separator or trailing separator/letters (e.g. `2027--06`, `2027=06`).
  const ymJunk = /^(\d{4})\s*[-/=]+\s*(\d{1,2})(?:\s*[-/=]+|\s*[a-zA-Z].*)?$/.exec(trimmed);
  if (ymJunk) {
    const year = Number(ymJunk[1]);
    const month = Number(ymJunk[2]);
    if (year < MIN_EXPIRY_YEAR || year > MAX_EXPIRY_YEAR) {
      return { isoDate: null, repaired: false, note: null, reason: 'out_of_range' };
    }
    const iso = formatMonthEnd(year, month);
    if (!iso) {
      return { isoDate: null, repaired: false, note: null, reason: 'invalid_date' };
    }
    return makeRepaired(trimmed, iso);
  }

  return { isoDate: null, repaired: false, note: null, reason: 'unparseable' };
}

/**
 * Parses a Layout A Excel `Stock Date` cell (`dd/mm/yy` text with 2-digit year = `20yy`,
 * or `dd/mm/yyyy`, `yyyy-mm-dd`, or Excel date serial).
 * Returns ISO `YYYY-MM-DD` for chronological comparison, or null if invalid.
 */
export function parseStockDate(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    const parts = excelSerialToDateParts(raw);
    if (!parts || parts.year < 1990 || parts.year > 2100) return null;
    return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || isExcelErrorText(trimmed)) return null;

  // dd/mm/yy (Layout A Excel format: "02/12/26" = 2 Dec 2026)
  const dmy2 = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2})$/.exec(trimmed);
  if (dmy2) {
    const day = Number(dmy2[1]);
    const month = Number(dmy2[2]);
    const year = 2000 + Number(dmy2[3]);
    return formatValidDate(year, month, day);
  }
  // dd/mm/yyyy
  const dmy4 = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(trimmed);
  if (dmy4) {
    const day = Number(dmy4[1]);
    const month = Number(dmy4[2]);
    const year = Number(dmy4[3]);
    return formatValidDate(year, month, day);
  }
  // yyyy-mm-dd (optional time)
  const ymd = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/.exec(trimmed);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    return formatValidDate(year, month, day);
  }
  return null;
}

/** Default IANA time zone for Uganda pharmacies when converting local legacy timestamps to UTC. */
export const DEFAULT_LEGACY_TIME_ZONE = 'Africa/Kampala';

const tzFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getTzFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = tzFormatterCache.get(timeZone);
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
    tzFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/**
 * Converts a wall-clock local date/time in an IANA time zone (default `Africa/Kampala`, UTC+3)
 * into a UTC epoch timestamp in milliseconds.
 *
 * Example: `2026-12-01 18:30:00` in `Africa/Kampala` -> `2026-12-01T15:30:00.000Z`.
 */
export function localDateTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  timeZone: string = DEFAULT_LEGACY_TIME_ZONE,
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

  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') {
    return guessUtc;
  }

  // Two-pass offset resolution handles DST transitions cleanly.
  const off1 = zoneOffsetAt(timeZone, guessUtc);
  const adjusted = guessUtc - off1;
  const off2 = zoneOffsetAt(timeZone, adjusted);
  return guessUtc - off2;
}

/** The zone's offset from UTC at `ms`, from the platform's time-zone data (one formatToParts). */
function rawZoneOffsetAt(fmt: Intl.DateTimeFormat, ms: number): number {
  const parts = fmt.formatToParts(new Date(ms));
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
}

const HOUR_MS = 3_600_000;
/** An hour asked for once so far (offsets are finite). */
const SEEN_ONCE = Number.POSITIVE_INFINITY;
/**
 * Per zone: the offset for each UTC hour, NaN for an hour in which the offset changes, or
 * SEEN_ONCE. Bounded: a long dump covers a few tens of thousands of hours at most.
 */
const zoneOffsetCache = new Map<string, Map<number, number>>();

/**
 * The zone's offset at `ms` (a whole second), remembered per UTC hour (T27 PERF-2): a dump has a
 * million sale times, and `formatToParts` twice for each was most of the reading time. From the
 * second time an hour is asked for, it is remembered when the offset is the same at its first and
 * last second; in an hour where it changes (a daylight-saving change, a zone change) every time is
 * worked out on its own, so the answers are exactly those of the uncached code.
 */
function zoneOffsetAt(timeZone: string, ms: number): number {
  let byHour = zoneOffsetCache.get(timeZone);
  if (!byHour) {
    byHour = new Map();
    zoneOffsetCache.set(timeZone, byHour);
  }
  const hour = Math.floor(ms / HOUR_MS);
  let off = byHour.get(hour);
  if (off === undefined) {
    // The first time an hour is asked for, work it out directly (as the uncached code did): a
    // file of expiry dates asks for each hour once, and checking the hour would cost two more.
    if (byHour.size >= 200_000) byHour.clear();
    byHour.set(hour, SEEN_ONCE);
    return rawZoneOffsetAt(getTzFormatter(timeZone), ms);
  }
  if (off === SEEN_ONCE) {
    const fmt = getTzFormatter(timeZone);
    const first = rawZoneOffsetAt(fmt, hour * HOUR_MS);
    const last = rawZoneOffsetAt(fmt, hour * HOUR_MS + HOUR_MS - 1000);
    off = first === last ? first : Number.NaN;
    byHour.set(hour, off);
  }
  return Number.isNaN(off) ? rawZoneOffsetAt(getTzFormatter(timeZone), ms) : off;
}

export function localDateTimeToUtcIso(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  timeZone: string = DEFAULT_LEGACY_TIME_ZONE,
): string | null {
  const ms = localDateTimeToUtcMs(year, month, day, hour, minute, second, timeZone);
  return ms === null ? null : new Date(ms).toISOString();
}
