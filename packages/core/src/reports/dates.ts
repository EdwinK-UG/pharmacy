import { toKampalaIsoDate } from '../fefo.js';

/**
 * Day and month maths for reports. Every day boundary is Africa/Kampala (UTC+3, no daylight
 * saving), as the rest of the app (HANDOFF §8). Business timestamps in the ledger are ISO UTC
 * strings, so a Kampala day is a half-open UTC range and the SQL that buckets rows by day shifts
 * by the same three hours.
 */
export const KAMPALA_OFFSET_HOURS = 3;
export const KAMPALA_OFFSET_MS = KAMPALA_OFFSET_HOURS * 3_600_000;
const DAY_MS = 86_400_000;

/** SQL (SQLite) expression: the Kampala calendar day `YYYY-MM-DD` of an ISO UTC timestamp column. */
export const SQL_KAMPALA_DAY = (col: string): string =>
  `substr(datetime(${col}, '+${String(KAMPALA_OFFSET_HOURS)} hours'), 1, 10)`;
export const SQL_KAMPALA_MONTH = (col: string): string =>
  `substr(datetime(${col}, '+${String(KAMPALA_OFFSET_HOURS)} hours'), 1, 7)`;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export class ReportRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportRangeError';
  }
}

export function assertIsoDay(day: string, what = 'date'): void {
  if (!DAY_RE.test(day)) throw new ReportRangeError(`Invalid ${what}: ${day}`);
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== day) {
    throw new ReportRangeError(`Invalid ${what}: ${day}`);
  }
}

/** Start of a Kampala day as an ISO UTC timestamp. */
export function kampalaDayStartIso(day: string): string {
  assertIsoDay(day);
  return new Date(Date.parse(`${day}T00:00:00Z`) - KAMPALA_OFFSET_MS).toISOString();
}

export function addDaysIso(day: string, days: number): string {
  assertIsoDay(day);
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole calendar days from `a` to `b` (positive when `b` is later). */
export function diffDaysIso(a: string, b: string): number {
  assertIsoDay(a);
  assertIsoDay(b);
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

export interface DayRange {
  /** First Kampala day, inclusive. */
  fromDay: string;
  /** Last Kampala day, inclusive. */
  toDay: string;
}

/** Half-open UTC bounds `[fromIso, toExclusiveIso)` covering `fromDay` to `toDay` inclusive. */
export function rangeBounds(range: DayRange): { fromIso: string; toExclusiveIso: string } {
  assertIsoDay(range.fromDay, 'start date');
  assertIsoDay(range.toDay, 'end date');
  if (range.fromDay > range.toDay) {
    throw new ReportRangeError('The start date is after the end date');
  }
  return {
    fromIso: kampalaDayStartIso(range.fromDay),
    toExclusiveIso: kampalaDayStartIso(addDaysIso(range.toDay, 1)),
  };
}

/** The wall-clock range of an HLC (`<13 digits>-...`) for a half-open UTC ISO range. */
export function hlcBounds(range: DayRange): { fromHlc: string; toHlcExclusive: string } {
  const { fromIso, toExclusiveIso } = rangeBounds(range);
  const pad = (iso: string): string => String(Date.parse(iso)).padStart(13, '0');
  return { fromHlc: pad(fromIso), toHlcExclusive: pad(toExclusiveIso) };
}

/** `YYYY-MM` of a Kampala `YYYY-MM-DD`. */
export function monthOf(day: string): string {
  return day.slice(0, 7);
}

/** `YYYY-MM` shifted by whole months. */
export function addMonthsToMonth(month: string, months: number): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  const total = y * 12 + (m - 1) + months;
  return `${String(Math.floor(total / 12)).padStart(4, '0')}-${String((total % 12) + 1).padStart(2, '0')}`;
}

/** Integer basis points of `numerator / denominator` (half up), or `null` when it is undefined. */
export function ratioBps(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return Math.floor((numerator * 20_000 + denominator) / (2 * denominator));
}

/**
 * The "as at" day of a report that reads the CURRENT position (stock on hand, what customers owe):
 * those tables hold today's balances only, so a day in the past would silently show today's
 * numbers under an old date. A past day is refused; today (the default) and a later day (a
 * projection: which batches will have expired, which invoices will be overdue by then) are fine.
 * `nowMs` is for tests.
 */
export function resolveAsOfDay(asOfDay: string | undefined, nowMs?: number): string {
  const today = toKampalaIsoDate(nowMs ?? Date.now());
  const day = asOfDay ?? today;
  assertIsoDay(day, 'date');
  if (day < today) {
    throw new ReportRangeError(
      `This report shows the position as it stands now, so a date before today (${today}) is not available. Choose today or a later date`,
    );
  }
  return day;
}
