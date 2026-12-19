import type { DayCloseReport } from '@dawa/core';
import { describe, expect, it } from 'vitest';
import { dayCloseDocument } from './documents.js';

/** A day-close report with one shift; only the fields the document reads. */
function report(openedAt: string): DayCloseReport {
  return {
    day: '2026-11-28',
    sales: {
      count: 0,
      grossUgx: 0,
      discountsUgx: 0,
      roundingUgx: 0,
      taxUgx: 0,
      netUgx: 0,
      paymentsByMethod: {},
    },
    receivedOnAccount: { totalUgx: 0 },
    cashRefundsUgx: 0,
    voids: { count: 0, totalUgx: 0 },
    refunds: { count: 0, totalUgx: 0 },
    shifts: [
      {
        userName: 'Cashier A',
        openedAt,
        openingFloatUgx: 50_000,
        netSalesUgx: 0,
        expectedCashUgx: 50_000,
        countedCashUgx: null,
        cashVarianceUgx: null,
        status: 'open',
        spansDays: false,
      },
    ],
    cash: { expectedUgx: 50_000, countedUgx: null, varianceUgx: null },
    byUser: [],
    numbers: { missing: [], missingCount: 0, repeated: [] },
  } as unknown as DayCloseReport;
}

const openedCell = (openedAt: string) =>
  dayCloseDocument(report(openedAt)).tables.find((t) => t.heading === 'Shifts')?.rows[0]?.[1];

describe('day close: shift times are Kampala times (R4-M4)', () => {
  it('a shift opened at 22:30 UTC opened at 01:30 the next day in Kampala', () => {
    expect(openedCell('2026-11-27T22:30:00.000Z')).toBe('28/11/2026 01:30');
  });

  it('a 07:30 opening is not printed three hours early', () => {
    expect(openedCell('2026-11-28T04:30:00.000Z')).toBe('28/11/2026 07:30');
  });
});
