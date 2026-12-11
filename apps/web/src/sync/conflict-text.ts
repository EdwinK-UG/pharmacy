/**
 * What Devices & sync says about a clash, in plain words (ADR-025 §2). Pure, so each sentence is
 * tested (DevicesView reads the details and shows these).
 */
import { formatUgx, ugx, type WholesaleReturnConflictDetails } from '@dawa/core';

/** How a wholesale return was paid back, in the words of the Returns screen. */
export const PAID_BY: Record<'cash' | 'momo_mtn' | 'momo_airtel' | 'card' | 'insurance', string> = {
  cash: 'cash',
  momo_mtn: 'MTN MoMo',
  momo_airtel: 'Airtel Money',
  card: 'card',
  insurance: 'insurance',
};

/**
 * The same goods of an invoice taken back on two devices (ADR-031): the goods of both are kept, the
 * later return's money is not in the books. Says which credit note counts, and what the later
 * device gave the customer that the books do not count: the invoice credit, and any pay-back
 * (a split return names both).
 */
export function wholesaleReturnConflictText(
  d: WholesaleReturnConflictDetails,
  deviceId: string,
): string {
  const later = d.laterCreditNoteNumber;
  const head =
    d.firstCreditNoteNumber === later
      ? `Credit note ${later} takes back more of invoice ${d.invoiceNumber} than was sold. Its goods are in quarantine, but it does not count in the books.`
      : `Two devices took back the same goods of invoice ${d.invoiceNumber} while offline (${d.firstCreditNoteNumber} and ${later}). The goods of both are in quarantine. ${
          d.firstCounts
            ? `${d.firstCreditNoteNumber} counts in the books; ${later} does not.`
            : 'Neither counts in the books.'
        }`;
  const money: string[] = [];
  // What the later return credited to the invoice (or account), beyond what it paid back.
  const credit = Math.max(0, d.notCreditedUgx - d.paidBackUgx);
  if (credit > 0) {
    money.push(`The customer did not get the ${formatUgx(ugx(credit))} credit of ${later}.`);
  }
  if (d.paidBackUgx > 0) {
    const amount = formatUgx(ugx(d.paidBackUgx));
    money.push(
      d.paidBackBy === 'cash' || d.paidBackBy === null
        ? `Device ${deviceId} paid back ${amount} in cash that the books do not count: check the cash.`
        : `Device ${deviceId} paid back ${amount} by ${PAID_BY[d.paidBackBy]} that the books do not count: check the payment.`,
    );
  }
  return [head, ...money].join(' ');
}
