/**
 * What Devices & sync says about two returns of the same goods (ADR-031; review of #162): which
 * credit note counts, and what the later device gave that the books do not count. Made-up numbers.
 */
import type { WholesaleReturnConflictDetails } from '@dawa/core';
import { describe, expect, it } from 'vitest';
import {
  keyAfterRestoreText,
  notAppliedChangeText,
  notSignedChangeText,
  saleNumberConflictText,
  wholesaleReturnConflictText,
} from './conflict-text.js';

const base: WholesaleReturnConflictDetails = {
  invoiceNumber: 'INV-1',
  firstCreditNoteNumber: 'CN-1',
  laterCreditNoteNumber: 'CN-2',
  paidBackUgx: 0,
  paidBackBy: null,
  notCreditedUgx: 1400,
  firstCounts: true,
};

describe('a wholesale return clash in plain words', () => {
  it('when the first credit note does not count either, says neither counts (review #162)', () => {
    expect(
      wholesaleReturnConflictText(
        {
          ...base,
          firstCreditNoteNumber: 'CN-2',
          laterCreditNoteNumber: 'CN-3',
          firstCounts: false,
        },
        'desk-a',
      ),
    ).toBe(
      'Two devices took back the same goods of invoice INV-1 while offline (CN-2 and CN-3). The goods of both are in quarantine. Neither counts in the books. The customer did not get the UGX 1,400 credit of CN-3.',
    );
  });

  it('names the credit note that counts and the one that does not', () => {
    expect(wholesaleReturnConflictText(base, 'desk-b')).toBe(
      'Two devices took back the same goods of invoice INV-1 while offline (CN-1 and CN-2). The goods of both are in quarantine. CN-1 counts in the books; CN-2 does not. The customer did not get the UGX 1,400 credit of CN-2.',
    );
  });

  it('a cash pay-back: what the later device paid, not "paid twice"', () => {
    // The reviewer's case: the first return paid back UGX 1,400, the later one UGX 2,800.
    const text = wholesaleReturnConflictText(
      { ...base, paidBackUgx: 2800, paidBackBy: 'cash', notCreditedUgx: 2800 },
      'desk-b',
    );
    expect(text).toContain(
      'Device desk-b paid back UGX 2,800 in cash that the books do not count: check the cash.',
    );
    expect(text).not.toMatch(/twice|did not get/);
  });

  it('a pay-back by mobile money or card: check the payment', () => {
    expect(
      wholesaleReturnConflictText(
        { ...base, paidBackUgx: 1400, paidBackBy: 'momo_mtn', notCreditedUgx: 1400 },
        'desk-b',
      ),
    ).toContain(
      'Device desk-b paid back UGX 1,400 by MTN MoMo that the books do not count: check the payment.',
    );
    expect(
      wholesaleReturnConflictText(
        { ...base, paidBackUgx: 700, paidBackBy: 'card', notCreditedUgx: 700 },
        'desk-b',
      ),
    ).toContain('paid back UGX 700 by card that the books do not count: check the payment.');
  });

  it('a split return names both the credit and the pay-back', () => {
    const text = wholesaleReturnConflictText(
      { ...base, paidBackUgx: 1000, paidBackBy: 'cash', notCreditedUgx: 2800 },
      'desk-b',
    );
    expect(text).toContain('The customer did not get the UGX 1,800 credit of CN-2.');
    expect(text).toContain(
      'Device desk-b paid back UGX 1,000 in cash that the books do not count: check the cash.',
    );
  });

  it('one return that went over on its own', () => {
    expect(wholesaleReturnConflictText({ ...base, firstCreditNoteNumber: 'CN-2' }, 'desk-b')).toBe(
      'Credit note CN-2 takes back more of invoice INV-1 than was sold. Its goods are in quarantine, but it does not count in the books. The customer did not get the UGX 1,400 credit of CN-2.',
    );
  });

  it('says "device", never "desk", and nothing about money when there was none', () => {
    const text = wholesaleReturnConflictText({ ...base, notCreditedUgx: 0 }, 'desk-b');
    expect(text).not.toMatch(/\bdesks?\b/i);
    expect(text.endsWith('CN-2 does not.')).toBe(true);
  });
});

describe('a change from another device that was not applied', () => {
  it('says who, what and which device, in plain words', () => {
    expect(notAppliedChangeText('user.updated', 'Grace', 'TILL-2')).toBe(
      'A change made on device TILL-2 was not applied: Grace may not change a user. If it was meant, the owner can make it again here.',
    );
  });
  it('names each kind of change', () => {
    expect(notAppliedChangeText('setting.changed', 'Sam', 'D')).toContain(
      'may not change a setting',
    );
    expect(notAppliedChangeText('patient.erased', 'Sam', 'D')).toContain('may not erase a patient');
    expect(notAppliedChangeText('sync.device_removed', 'Sam', 'D')).toContain(
      'may not remove a device',
    );
    expect(notAppliedChangeText('price_list_item.set', 'Sam', 'D')).toContain(
      'may not change a price list price',
    );
    expect(notAppliedChangeText('role.permissions_set', 'Sam', 'D')).toContain(
      'may not change what a role may do',
    );
    expect(notAppliedChangeText('product.upserted', 'Sam', 'D')).toContain(
      'may not change a product',
    );
    expect(notAppliedChangeText('product_unit.upserted', 'Sam', 'D')).toContain(
      'may not change a pack or its price',
    );
    expect(notAppliedChangeText('product_barcode.upserted', 'Sam', 'D')).toContain(
      'may not change a barcode',
    );
  });
  it('says which sale keeps a number given twice', () => {
    const text = saleNumberConflictText('RCP-A1B2-000123', 'RCP-A1B2-000123 (s-2)', 'D');
    expect(text).toContain('Two sales were given number RCP-A1B2-000123.');
    expect(text).toContain('is shown as RCP-A1B2-000123 (s-2)');
    expect(text).toContain('Both sales count.');
  });
});

describe('changes in another person name, and keys set after a restore (ADR-035)', () => {
  it('says who, what and where, and what to do', () => {
    expect(notSignedChangeText('setting.changed', 'Grace', 'TILL-2')).toBe(
      "A change made on device TILL-2 was not applied: it was made in Grace's name, to change a setting, without their password. If it was meant, Grace can make it again here.",
    );
    expect(keyAfterRestoreText('Grace', 'TILL-2')).toBe(
      'Grace set a new password on device TILL-2 straight after a backup was restored there. If nobody restored a backup on that device, remove it in Devices & sync now, then ask another owner to set a new password for Grace in Users. With no other owner, restore your latest backup on one till and set a new password there.',
    );
  });
});
