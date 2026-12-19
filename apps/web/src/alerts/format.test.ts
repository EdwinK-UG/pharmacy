import { describe, expect, it } from 'vitest';
import { formatKampala, formatKampalaTime } from './format.js';

describe('alert times are shown in Kampala time (T61)', () => {
  it('"Last checked" is HH:mm in Africa/Kampala (UTC+3), whatever the PC clock zone', () => {
    // 09:05 UTC is 12:05 in Kampala; 22:30 UTC is 01:30 the next day there.
    expect(formatKampalaTime('2026-12-12T09:05:41.000Z')).toBe('12:05');
    expect(formatKampalaTime('2026-12-12T22:30:00.000Z')).toBe('01:30');
  });

  it('leaves an unreadable time as it is', () => {
    expect(formatKampalaTime('not a time')).toBe('not a time');
  });

  it('agrees with the date-and-time form', () => {
    expect(formatKampala('2026-12-12T22:30:00.000Z')).toBe('13/12/2026 01:30');
  });
});
