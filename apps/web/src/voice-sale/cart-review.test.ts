import { describe, it, expect, afterEach } from 'vitest';
import { buildCartLine } from '../pos/cart-line.js';
import type { PosProductRecord } from '../pos/RetailPos.js';
import { voiceProduct, checkVoiceCart, coversCart, reviewKey } from './cart-review.js';
import {
  peekVoiceDraft,
  recordPendingVoiceDraft,
  reconcileVoiceDraft,
  resetVoiceDraftForTests,
} from './draft-store.js';

const tablet = { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 100, splittable: true };
const strip = { ...tablet, level: 'strip', name: 'Strip', baseQty: 10 };
const product: PosProductRecord = {
  id: 'p',
  brandName: 'A',
  genericName: 'B',
  genericId: null,
  regClass: 'ClassB',
  dosageForm: 'tablet',
  strengthValue: '20',
  strengthUnit: 'mg',
  units: [tablet, strip],
  synonyms: [],
  barcodes: [],
  batches: [],
  totalSellableBase: 100,
};
const line = {
  ...buildCartLine({
    lineKey: 'line',
    prod: product,
    unit: tablet,
    qty: 10,
    batch: { batchId: 'b', batchNo: 'B', costBaseUgx: 1, expiryDate: null },
    unallocatedNegative: false,
    preserved: undefined,
  }),
  voiceProduct: voiceProduct(product),
};
const other = { ...line, qty: 1, unitLevel: 'strip', unitBaseQty: 10 };
const products = new Map([[product.id, product]]);
const registered = new Set(['p']);

describe('confirmed voice cart', () => {
  afterEach(resetVoiceDraftForTests);
  it('compares a complete allocation with the directions and current product', () => {
    const first = {
      ...line,
      qty: 8,
      requestUnitLevel: 'strip',
      labelInstructions: 'Take one twice daily for five days',
      dosageShorthand: '1x2x5',
      suggestedBaseQty: 10,
    };
    const split = [first, { ...first, qty: 2 }];
    expect(checkVoiceCart(split, products, registered)).toContain('1 Strip (10 base units)');
    expect(() => checkVoiceCart([first], products, registered)).toThrow(/quantity/);
    expect(() => checkVoiceCart(split, products, new Set())).toThrow(/changed/);
    for (const edit of [
      { strengthValue: '30' },
      { regClass: 'OTC' },
      { dosageForm: 'capsule' },
      { units: [tablet, { ...strip, baseQty: 20 }] },
    ]) {
      expect(() =>
        checkVoiceCart(split, new Map([['p', { ...product, ...edit }]]), registered),
      ).toThrow(/changed/);
    }
  });
  it('checks cashier, clock, duty scope, count, unit and label on every reuse', () => {
    const review = {
      key: reviewKey([line]),
      scope: 'classes_a_b',
      issued: 500,
      cashier: 'a',
      reviewers: ['b'],
    };
    const valid = (item: typeof line, staff = 'a', scope = review.scope, now = 600) =>
      coversCart(review, [item], staff, scope, now);
    expect(valid(line)).toBe(true);
    expect(valid(line, 'a', review.scope, 500 + 15 * 60000)).toBe(false);
    expect(valid(line, 'a', review.scope, 499)).toBe(false);
    expect(valid(line, 'b')).toBe(false);
    expect(valid(line, 'a', 'all')).toBe(false);
    for (const item of [other, { ...line, qty: 11 }, { ...line, labelInstructions: 'Changed' }])
      expect(valid(item)).toBe(false);
  });
  it('drops only the removed request, even when the other unit covers the entire amount', () => {
    recordPendingVoiceDraft('a', {
      input: 'typed',
      lines: ['tablet', 'strip'].map((finalUnitLevel) => ({
        productId: 'p',
        matchRank: 1,
        finalQtyBase: 10,
        heardQtyBase: 10,
        qtyChanged: false,
        productChanged: false,
        finalUnitLevel,
        flags: [],
        approverUserId: null,
      })),
    });
    reconcileVoiceDraft([line], [line, other]);
    expect(peekVoiceDraft()?.lines.map((l) => l.finalUnitLevel)).toEqual(['tablet']);
    reconcileVoiceDraft([{ ...line, qty: 11 }], [line]);
    expect(peekVoiceDraft()).toBeNull();
  });
});
