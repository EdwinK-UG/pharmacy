import { describe, expect, it } from 'vitest';
import { headerCheckFrom, headerNeedsCheck } from './header-check.js';

const header = {
  supplier: 'S1 Pharma',
  invoiceNo: 'INV-7',
  invoiceDate: '2026-11-30',
  total: 66000,
};

describe('header check of a cloud reading Max read', () => {
  it('marks the details the check changed, with its notes, and nothing when it changed none', () => {
    expect(headerCheckFrom(header)).toBeNull();
    const check = headerCheckFrom({
      ...header,
      uncertain: ['total', 'invoiceNo'],
      reviewNotes: ['invoice total "60000" → "66000" (photo says 66,000)'],
    });
    expect(check).toEqual({
      fields: ['invoiceNo', 'total'],
      notes: ['invoice total "60000" → "66000" (photo says 66,000)'],
    });
    expect(headerNeedsCheck(check, 'total')).toBe(true);
    expect(headerNeedsCheck(check, 'supplier')).toBe(false);
    expect(headerNeedsCheck(null, 'total')).toBe(false);
  });

  it('keeps the earlier pages’ marks when the next page is added', () => {
    const first = headerCheckFrom({ ...header, uncertain: ['supplier'], reviewNotes: ['a'] });
    const next = headerCheckFrom({ ...header, uncertain: ['total'], reviewNotes: ['b'] }, first);
    expect(next).toEqual({ fields: ['supplier', 'total'], notes: ['a', 'b'] });
    expect(headerCheckFrom(header, first)).toEqual(first);
  });
});
