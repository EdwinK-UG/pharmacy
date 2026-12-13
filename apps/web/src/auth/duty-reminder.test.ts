import { describe, expect, it } from 'vitest';
import { DUTY_REMINDER_MS, dutyEndsAt, dutyReminder } from './duty-reminder.js';

const START = '2026-12-13T06:00:00.000Z'; // 09:00 in Kampala

describe('the reminder before a duty sign-in runs out', () => {
  it('ends 12 hours after it started', () => {
    expect(dutyEndsAt(START)).toBe(Date.parse('2026-12-13T18:00:00.000Z'));
  });

  it('says nothing until the last half hour, then names the time in Kampala', () => {
    const end = dutyEndsAt(START);
    expect(dutyReminder(START, Date.parse(START))).toBeNull();
    expect(dutyReminder(START, end - DUTY_REMINDER_MS - 1)).toBeNull();
    expect(dutyReminder(START, end - DUTY_REMINDER_MS)).toBe(
      'Duty ends at 21:00. Sign in on duty again to keep selling prescription medicines.',
    );
    expect(dutyReminder(START, end - 1)).not.toBeNull();
    expect(dutyReminder(START, end)).toBeNull();
  });
});
