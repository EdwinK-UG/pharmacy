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

/**
 * Two sales given one receipt or invoice number: the first in ledger order keeps it, the later one
 * is shown under its own name. Both sales and their money count.
 */
export function saleNumberConflictText(
  number: string,
  laterNumber: string,
  deviceId: string,
): string {
  return `Two sales were given number ${number}. The first keeps it; the other one, from device ${deviceId}, is shown as ${laterNumber}. Both sales count. Check the paper receipts with this number.`;
}

/** What each re-checked change is, in the words of the screens that make it (ADR-033). */
const CHANGE_LABEL: Record<string, string> = {
  'user.created': 'add a user',
  'user.updated': 'change a user',
  'user.credential_set': 'set a PIN or password',
  'role.permissions_set': 'change what a role may do',
  'setting.changed': 'change a setting',
  'patient.erased': 'erase a patient',
  'sync.device_removed': 'remove a device',
  'price_list.upserted': 'change a price list',
  'price_list_item.set': 'change a price list price',
  'product.upserted': 'change a product',
  'product_unit.upserted': 'change a pack or its price',
  'product_barcode.upserted': 'change a barcode',
};

/**
 * A change from another device that this device did not apply (ADR-033): the person who made it
 * could not make that change here. Says who, what and where, so the owner can make it again if it
 * was meant.
 */
export function notAppliedChangeText(opType: string, who: string, deviceId: string): string {
  const what = CHANGE_LABEL[opType] ?? 'make that change';
  return `A change made on device ${deviceId} was not applied: ${who} may not ${what}. If it was meant, the owner can make it again here.`;
}

/**
 * A change to users, roles or settings from another device that this device did not apply
 * (ADR-035): it was made in someone's name without their password.
 */
export function notSignedChangeText(opType: string, who: string, deviceId: string): string {
  const what = CHANGE_LABEL[opType] ?? 'make that change';
  return `A change made on device ${deviceId} was not applied: it was made in ${who}'s name, to ${what}, without their password. If it was meant, ${who} can make it again here.`;
}

/**
 * Someone set a new password, with a new signing key, straight after a restore (ADR-035):
 * accepted, and shown on every device, because a backup carries no keys.
 */
export function keyAfterRestoreText(who: string, deviceId: string): string {
  return `${who} set a new password on device ${deviceId} straight after a backup was restored there. If nobody restored a backup on that device, remove it in Devices & sync now, then ask another owner to set a new password for ${who} in Users. With no other owner, restore your latest backup on one till and set a new password there.`;
}
