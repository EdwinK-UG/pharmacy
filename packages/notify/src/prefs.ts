import { addDaysToIsoDate, kampalaInstant, kampalaParts, parseHm } from './kampala.js';

/** PLAN §8.2: each user picks a channel, immediate vs digest, quiet hours and a minimum severity. */
export type Severity = 'info' | 'warning' | 'critical';
export const SEVERITIES: readonly Severity[] = ['info', 'warning', 'critical'];
export const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };

/** Alert types a preference can target. `*` is the user's default for every type. */
export type AlertType = 'expiry' | 'low_stock' | 'backup';
export const ALERT_TYPES: readonly AlertType[] = ['expiry', 'low_stock', 'backup'];
export type PrefAlertType = AlertType | '*';

/** `in_app` is always on. `sms` needs a gateway plugin that is not built yet (Q16). */
export type Channel = 'in_app' | 'email' | 'sms';
export type DeliveryMode = 'immediate' | 'daily' | 'weekly';

export interface NotificationPrefs {
  channels: Channel[];
  delivery: DeliveryMode;
  /** Digest time `HH:MM`, Africa/Kampala. */
  digestTime: string;
  /** Weekly digest day: 0 = Sunday … 6 = Saturday. */
  digestWeekday: number;
  /** Quiet hours `HH:MM`, may wrap midnight (e.g. 22:00–06:00). Both null = none. */
  quietStart: string | null;
  quietEnd: string | null;
  /** When true, critical alerts ignore quiet hours. */
  quietAllowCritical: boolean;
  minSeverity: Severity;
  emailAddress: string | null;
}

export const DEFAULT_PREFS: NotificationPrefs = {
  channels: ['in_app'],
  delivery: 'immediate',
  digestTime: '08:00',
  digestWeekday: 1,
  quietStart: null,
  quietEnd: null,
  quietAllowCritical: false,
  minSeverity: 'info',
  emailAddress: null,
};

export interface StoredPrefs {
  alertType: PrefAlertType;
  prefs: NotificationPrefs;
}

/**
 * The preferences that apply to one alert type: the exact row, else the user's `*` row, else the
 * defaults. The e-mail address falls back to the `*` row so it is entered once.
 */
export function resolvePrefs(rows: readonly StoredPrefs[], type: AlertType): NotificationPrefs {
  const exact = rows.find((r) => r.alertType === type)?.prefs;
  const star = rows.find((r) => r.alertType === '*')?.prefs;
  const base = exact ?? star ?? DEFAULT_PREFS;
  return { ...base, emailAddress: base.emailAddress ?? star?.emailAddress ?? null };
}

export function meetsMinSeverity(prefs: NotificationPrefs, severity: Severity): boolean {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[prefs.minSeverity];
}

function quietWindow(prefs: NotificationPrefs): { start: number; end: number } | null {
  if (prefs.quietStart === null || prefs.quietEnd === null) return null;
  const start = parseHm(prefs.quietStart);
  const end = parseHm(prefs.quietEnd);
  return start === end ? null : { start, end };
}

export function inQuietHours(prefs: NotificationPrefs, nowMs: number): boolean {
  const w = quietWindow(prefs);
  if (!w) return false;
  const { minutes } = kampalaParts(nowMs);
  return w.start < w.end
    ? minutes >= w.start && minutes < w.end
    : minutes >= w.start || minutes < w.end;
}

/**
 * When an immediate message may go out: now, unless it falls in quiet hours (and is not a
 * critical alert the user lets through), in which case the moment quiet hours end.
 */
export function releaseTime(prefs: NotificationPrefs, severity: Severity, nowMs: number): number {
  if (!inQuietHours(prefs, nowMs)) return nowMs;
  if (severity === 'critical' && prefs.quietAllowCritical) return nowMs;
  const w = quietWindow(prefs);
  if (!w) return nowMs;
  const { date, minutes } = kampalaParts(nowMs);
  const endDate = w.start < w.end || minutes < w.end ? date : addDaysToIsoDate(date, 1);
  return kampalaInstant(endDate, w.end);
}

export interface DigestSlot {
  /** Unique per digest period, e.g. `daily:2026-11-28` or `weekly:2026-11-23`. */
  key: string;
  /** When the digest becomes due (epoch ms). */
  dueAtMs: number;
}

/**
 * The most recent digest slot at or before `nowMs`: today's time (daily), or the latest
 * configured weekday at that time (weekly). The digest for a slot is queued once.
 */
export function latestDigestSlot(
  prefs: NotificationPrefs,
  mode: 'daily' | 'weekly',
  nowMs: number,
): DigestSlot {
  const at = parseHm(prefs.digestTime);
  const { date, minutes, weekday } = kampalaParts(nowMs);
  let slotDate = date;
  if (mode === 'daily') {
    if (minutes < at) slotDate = addDaysToIsoDate(date, -1);
    return { key: `daily:${slotDate}`, dueAtMs: kampalaInstant(slotDate, at) };
  }
  let back = (weekday - prefs.digestWeekday + 7) % 7;
  if (back === 0 && minutes < at) back = 7;
  slotDate = addDaysToIsoDate(date, -back);
  return { key: `weekly:${slotDate}`, dueAtMs: kampalaInstant(slotDate, at) };
}
