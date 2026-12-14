import type { DayCloseReport } from '@dawa/core';
import { describe, expect, it } from 'vitest';
import { dayCloseDocument } from './documents.js';

/** A day-close report with no sales; only the fields the document reads. */
function report(numbers: DayCloseReport['numbers']): DayCloseReport {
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
    shifts: [],
    cash: { expectedUgx: 0, countedUgx: null, varianceUgx: null },
    byUser: [],
    numbers,
  } as unknown as DayCloseReport;
}

const numbersTable = (numbers: DayCloseReport['numbers']) =>
  dayCloseDocument(report(numbers)).tables.find((t) => t.heading === 'Receipt and invoice numbers');

describe('day close: receipt and invoice numbers', () => {
  it('says so when no number is missing or given twice', () => {
    const t = numbersTable({ missing: [], missingCount: 0, repeated: [] });
    expect(t?.rows).toEqual([]);
    expect(t?.note).toBe('No number is missing or given twice.');
  });

  it('lists missing numbers and numbers given to two sales', () => {
    const t = numbersTable({
      missing: ['RCP-T1-000003'],
      missingCount: 1,
      repeated: [{ number: 'RCP-T1-000004', laterNumber: 'RCP-T1-000004 (sale-9)' }],
    });
    expect(t?.rows).toEqual([
      ['RCP-T1-000003', 'Missing: no sale with this number on this device'],
      ['RCP-T1-000004', 'Given to two sales: the later one is shown as RCP-T1-000004 (sale-9)'],
    ]);
    expect(t?.note).toMatch(/may only mean that till has not synced yet/);
  });

  it('counts the missing numbers it does not list', () => {
    const t = numbersTable({ missing: ['RCP-T1-000001'], missingCount: 70, repeated: [] });
    expect(t?.note).toMatch(/^70 numbers are missing; the first 1 are listed\./);
  });
});
