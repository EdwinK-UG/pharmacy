import { formatKampalaTimestamp } from '@dawa/print';
import { formatDay } from '../reports/format.js';

/**
 * Text printed on a wholesale invoice and delivery note. Times are stored in UTC; on paper they are
 * the Kampala wall clock, dd/mm/yyyy (review R4-M4): an invoice issued at 01:30 on the 28th is
 * dated the 28th, not the 27th.
 */
export function documentDateText(createdAtIso: string): string {
  return formatKampalaTimestamp(createdAtIso);
}

/** The due date is already a Kampala calendar day (yyyy-mm-dd): shown as dd/mm/yyyy. */
export function dueDateText(dueDate: string | null): string | null {
  return dueDate ? formatDay(dueDate) : null;
}

/** What the customer still owes on this invoice: less what was paid AND what credit notes took off (R4-S5). */
export function onAccountUgx(doc: { total: number; paid: number; credited: number }): number {
  return Math.max(0, doc.total - doc.paid - doc.credited);
}
