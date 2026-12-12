import { describe, expect, it } from 'vitest';
import { usableReportDay, usableReportParams, visibleRows } from './report-inputs.js';
import { defaultParams } from './runner.js';

const TODAY = '2026-12-11';

describe('report dates while typing (review R4-S7)', () => {
  it('skips the years a date field passes through on the way to 2026', () => {
    for (const day of ['0002-11-28', '0020-11-28', '0202-11-28', '1999-12-31', '2032-01-01']) {
      expect(usableReportDay(day, TODAY)).toBe(false);
    }
    for (const day of ['2000-01-01', '2026-11-28', '2031-12-31']) {
      expect(usableReportDay(day, TODAY)).toBe(true);
    }
    expect(usableReportDay('', TODAY)).toBe(false);
  });

  it('checks every date the report carries', () => {
    const p = defaultParams(TODAY);
    expect(usableReportParams(p, TODAY)).toBe(true);
    expect(usableReportParams({ ...p, fromDay: '0202-11-12' }, TODAY)).toBe(false);
    expect(usableReportParams({ ...p, day: '0020-12-11' }, TODAY)).toBe(false);
  });
});

describe('long report tables draw only the rows in view (review R4-P1)', () => {
  it('draws a screenful plus a margin, whatever the length', () => {
    const w = visibleRows(19_717, 0, 560, 32);
    expect(w.start).toBe(0);
    expect(w.end).toBe(28);
    expect(w.padTop).toBe(0);
    expect(w.padBottom).toBe((19_717 - 28) * 32);
  });

  it('keeps the scroll height true in the middle and at the end', () => {
    const mid = visibleRows(19_717, 320_000, 560, 32);
    expect(mid.start).toBe(9_990);
    expect(mid.end).toBe(10_028);
    expect(mid.padTop + (mid.end - mid.start) * 32 + mid.padBottom).toBe(19_717 * 32);
    const end = visibleRows(19_717, 19_717 * 32 - 560, 560, 32);
    expect(end.end).toBe(19_717);
    expect(end.padBottom).toBe(0);
  });

  it('handles a short table and a row height not yet measured', () => {
    expect(visibleRows(5, 0, 560, 32)).toEqual({ start: 0, end: 5, padTop: 0, padBottom: 0 });
    expect(visibleRows(100, 0, 560, 0).end).toBe(100);
  });
});
