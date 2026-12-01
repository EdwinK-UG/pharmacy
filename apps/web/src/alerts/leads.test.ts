import { describe, expect, it } from 'vitest';
import { leadsFromMonths } from './leads.js';

describe('leadsFromMonths', () => {
  it('turns "6, 3, 1" into 180/90/30 days, tightest critical', () => {
    expect(leadsFromMonths('6, 3, 1')).toEqual([
      { days: 180, severity: 'info' },
      { days: 90, severity: 'warning' },
      { days: 30, severity: 'critical' },
    ]);
  });
  it('sorts, de-duplicates and ignores junk', () => {
    expect(leadsFromMonths('1 ; 3 abc 3 -2 0')?.map((l) => l.days)).toEqual([90, 30]);
    expect(leadsFromMonths('2')).toEqual([{ days: 60, severity: 'critical' }]);
    expect(leadsFromMonths('')).toBeNull();
    expect(leadsFromMonths('x, 0, 500')).toBeNull();
  });
  it('supports half months', () => {
    expect(leadsFromMonths('1.5')?.[0]?.days).toBe(45);
  });
});
