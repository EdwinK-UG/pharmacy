import type { ColumnKind, ReportCell } from './model.js';

/** `1234567` -> `1,234,567`. Integer only; never touches a float. */
export function groupDigits(n: number): string {
  const sign = n < 0 ? '-' : '';
  const digits = String(Math.abs(Math.trunc(n)));
  return sign + digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** `2557` basis points -> `25.57%`. */
export function formatBps(bps: number): string {
  const sign = bps < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(bps));
  return `${sign}${String(Math.trunc(abs / 100))}.${String(abs % 100).padStart(2, '0')}%`;
}

/** `2026-11-27` -> `27/11/2026` (HANDOFF §8). */
export function formatDay(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(day);
  return m ? `${m[3] ?? ''}/${m[2] ?? ''}/${m[1] ?? ''}` : day;
}

/** `2026-11` -> `11/2026`. */
export function formatMonth(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  return m ? `${m[2] ?? ''}/${m[1] ?? ''}` : month;
}

/** A cell as text. A hidden value (`null`) shows as an en dash, never as 0. */
export function formatCell(kind: ColumnKind, value: ReportCell): string {
  if (value === null || value === '') return '–';
  if (typeof value === 'string' && kind !== 'text' && kind !== 'day' && kind !== 'month') {
    return value;
  }
  switch (kind) {
    case 'ugx':
    case 'int':
      return groupDigits(Number(value));
    case 'pct':
      return formatBps(Number(value));
    case 'day':
      return formatDay(String(value));
    case 'month':
      return /^\d{4}-\d{2}$/.test(String(value)) ? formatMonth(String(value)) : String(value);
    case 'text':
      return String(value);
  }
}

/** Kampala wall-clock stamp for headers and footers. */
export function formatStamp(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Kampala',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

/** A file name safe on every OS: `sales-2026-11-26_2026-11-27.xlsx`. */
export function reportFileName(slug: string, range: string, ext: 'xlsx' | 'pdf'): string {
  const safe = `${slug}-${range}`.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  return `${safe}.${ext}`;
}
