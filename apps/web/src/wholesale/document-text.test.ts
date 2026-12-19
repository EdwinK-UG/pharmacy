import { describe, expect, it } from 'vitest';
import { documentDateText, dueDateText, onAccountUgx } from './document-text.js';

describe('wholesale invoice and delivery note text (R4-M4, R4-S5)', () => {
  it('prints the date and time in Kampala, dd/mm/yyyy', () => {
    // 22:30 UTC on the 27th is 01:30 on the 28th in Kampala: the invoice is dated the 28th.
    expect(documentDateText('2026-11-27T22:30:00.000Z')).toBe('28/11/2026 01:30');
    expect(documentDateText('2026-11-28T06:05:00.000Z')).toBe('28/11/2026 09:05');
  });

  it('prints the due date as dd/mm/yyyy', () => {
    expect(dueDateText('2026-12-28')).toBe('28/12/2026');
    expect(dueDateText(null)).toBeNull();
  });

  it('what is still on account leaves out payments AND credit notes', () => {
    expect(onAccountUgx({ total: 100_000, paid: 30_000, credited: 20_000 })).toBe(50_000);
    expect(onAccountUgx({ total: 100_000, paid: 100_000, credited: 0 })).toBe(0);
    // a credit note on a paid invoice never shows a negative balance
    expect(onAccountUgx({ total: 100_000, paid: 100_000, credited: 28_000 })).toBe(0);
  });
});
