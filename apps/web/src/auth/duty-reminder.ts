/**
 * A pharmacist's duty sign-in lasts until they sign out, a shift closes on this till, or
 * `DUTY_HOURS_LIMIT` hours pass. The till warns in the last half hour of the hours limit, so the
 * pharmacist can sign in again before prescription-only sales stop.
 */
import { DUTY_HOURS_LIMIT } from '@dawa/core';

/** How long before the hours limit the till starts to warn. */
export const DUTY_REMINDER_MS = 30 * 60_000;

/** When the hours limit ends a duty sign-in that started at `startedAt` (ISO). */
export function dutyEndsAt(startedAt: string): number {
  return Date.parse(startedAt) + DUTY_HOURS_LIMIT * 60 * 60_000;
}

/** The warning to show now, or null while more than half an hour is left. */
export function dutyReminder(startedAt: string, nowMs: number): string | null {
  const end = dutyEndsAt(startedAt);
  if (!Number.isFinite(end) || end - nowMs > DUTY_REMINDER_MS || end <= nowMs) return null;
  const at = new Date(end).toLocaleTimeString('en-GB', {
    timeZone: 'Africa/Kampala',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `Duty ends at ${at}. Sign in on duty again to keep selling prescription medicines.`;
}
