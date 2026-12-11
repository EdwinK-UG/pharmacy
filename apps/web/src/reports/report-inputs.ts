import type { ReportParams } from './runner.js';

/**
 * How long a typed date waits before the report runs (review R4-S7). Chrome's date field moves
 * through 0002, 0020 and 0202 on the way to 2026, and each step used to start a full report.
 */
export const DATE_SETTLE_MS = 350;

const DATE_KEYS = ['fromDay', 'toDay', 'day'] as const;

/**
 * A date the report can use: from the year 2000 to five years after today. A year still being
 * typed (0002, 0202) asks for the whole ledger and is skipped until it is a real year.
 */
export function usableReportDay(day: string, today: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const year = Number(day.slice(0, 4));
  return year >= 2000 && year <= Number(today.slice(0, 4)) + 5;
}

export function usableReportParams(p: ReportParams, today: string): boolean {
  return DATE_KEYS.every((k) => usableReportDay(p[k], today));
}

/**
 * The rows of a long table to put on screen (review R4-P1). A 2-year sales-by-product report has
 * about 20,000 rows; drawing them all froze the screen for about 4 s on a slow PC. Only the rows
 * in view, plus a few either side, are drawn; spacers above and below keep the scroll bar true.
 */
export function visibleRows(
  total: number,
  scrollTop: number,
  viewportPx: number,
  rowPx: number,
  overscan = 10,
): { start: number; end: number; padTop: number; padBottom: number } {
  const row = Math.max(1, rowPx);
  const start = Math.min(total, Math.max(0, Math.floor(scrollTop / row) - overscan));
  const end = Math.min(total, Math.ceil((scrollTop + viewportPx) / row) + overscan);
  return { start, end, padTop: start * row, padBottom: (total - end) * row };
}
