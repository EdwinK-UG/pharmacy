import type { Severity } from '@dawa/notify';

/** The built-in rule counts a month as 30 days (180 / 90 / 30 = 6 / 3 / 1 months). */
export const DAYS_PER_MONTH = 30;

/** "6, 3, 1" months -> leads. The nearest lead is critical, the one before warning, the rest info. */
export function leadsFromMonths(text: string): { days: number; severity: Severity }[] | null {
  const months = [
    ...new Set(
      text
        .split(/[ ,;]+/)
        .map((t) => Number.parseFloat(t))
        .filter((n) => Number.isFinite(n) && n > 0 && n <= 120),
    ),
  ].sort((a, b) => b - a);
  if (months.length === 0) return null;
  return months.map((m, i) => {
    const fromEnd = months.length - 1 - i;
    const severity: Severity = fromEnd === 0 ? 'critical' : fromEnd === 1 ? 'warning' : 'info';
    return { days: Math.round(m * DAYS_PER_MONTH), severity };
  });
}
