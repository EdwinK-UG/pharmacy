import { baseQty, ugx, type BatchCandidate } from '@dawa/core';
import { describe, expect, it } from 'vitest';
import {
  distributeDiscount,
  doseUnitIsBaseUnit,
  groupQtyInUnit,
  lineGroupKey,
  planRequest,
  quotedPackPrice,
  reallocateCart,
  replaceGroups,
  updateGroupMeta,
} from './cart-model.js';
import type { CartLine, PosProductRecord } from './RetailPos.js';

const TAB = { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 400, splittable: true };
const BOX = {
  level: 'box',
  name: 'Box (100)',
  baseQty: 100,
  sellPriceUgx: 30_000,
  splittable: true,
};

const batch = (id: string, expiry: string, qty: number): BatchCandidate => ({
  id,
  productId: 'p1',
  batchNo: id.toUpperCase(),
  expiryDate: expiry,
  status: 'available',
  qtyBase: baseQty(qty),
  costPerBaseUnit: ugx(200),
});

const prod = (batches: BatchCandidate[]): PosProductRecord => ({
  id: 'p1',
  brandName: 'Amoxyl',
  genericId: null,
  genericName: '',
  synonyms: [],
  strengthValue: '500',
  strengthUnit: 'mg',
  dosageForm: 'capsule',
  regClass: 'OTC',
  units: [BOX, TAB],
  barcodes: [],
  batches,
  totalSellableBase: batches.reduce((a, b) => a + (b.qtyBase as number), 0),
});

let k = 0;
const key = () => `k${String((k += 1))}`;
const total = (lines: CartLine[]) =>
  lines.reduce((a, l) => a + l.qty * l.unitPriceUgx - l.discountUgx, 0);
const TODAY = '2026-11-28';

describe('item 10: one pack split over two batches', () => {
  it('costs the pack price, not loose-tablet prices', () => {
    const p = prod([batch('b1', '2027-01-31', 60), batch('b2', '2028-01-31', 200)]);
    const plan = planRequest({
      prod: p,
      targetUnit: BOX,
      qty: 1,
      existing: [],
      asOfIso: TODAY,
      lineKey: key,
    });
    expect(plan.shortfallBase).toBe(0);
    expect(plan.lines.map((l) => [l.batchId, l.qty * l.unitBaseQty])).toEqual([
      ['b1', 60],
      ['b2', 40],
    ]);
    expect(total(plan.lines)).toBe(30_000);
    expect(plan.lines.every((l) => l.requestUnitLevel === 'box')).toBe(true);
  });

  it('keeps whole boxes as box lines and prorates only the straddling part', () => {
    const p = prod([batch('b1', '2027-01-31', 150), batch('b2', '2028-01-31', 500)]);
    const plan = planRequest({
      prod: p,
      targetUnit: BOX,
      qty: 3,
      existing: [],
      asOfIso: TODAY,
      lineKey: key,
    });
    expect(total(plan.lines)).toBe(90_000);
  });

  it('the no-stock rest of a pack shares the pack price too', () => {
    const p = prod([batch('b1', '2027-01-31', 70)]);
    const plan = planRequest({
      prod: p,
      targetUnit: BOX,
      qty: 1,
      existing: [],
      asOfIso: TODAY,
      lineKey: key,
    });
    expect(plan.shortfallBase).toBe(30);
    expect(plan.lines.at(-1)?.unallocatedNegative).toBe(true);
    expect(total(plan.lines)).toBe(30_000);
  });
});

describe('item 12: discounts survive a rebuild and are clamped', () => {
  it('distributes a carried discount without exceeding any line', () => {
    const lines = planRequest({
      prod: prod([batch('b1', '2027-01-31', 60), batch('b2', '2028-01-31', 200)]),
      targetUnit: BOX,
      qty: 1,
      existing: [],
      asOfIso: TODAY,
      lineKey: key,
    }).lines;
    const d = distributeDiscount(lines, 20_000);
    expect(d.reduce((a, l) => a + l.discountUgx, 0)).toBe(20_000);
    for (const l of d) expect(l.discountUgx).toBeLessThanOrEqual(l.qty * l.unitPriceUgx);
  });

  it('a smaller request clamps the carried discount to the new gross', () => {
    const p = prod([batch('b1', '2027-01-31', 1000)]);
    const plan = planRequest({
      prod: p,
      targetUnit: TAB,
      qty: 5,
      existing: [],
      asOfIso: TODAY,
      carriedDiscountUgx: 9_000,
      carriedDiscountReason: 'staff',
      lineKey: key,
    });
    expect(plan.lines[0]?.discountUgx).toBe(2_000);
    expect(plan.lines[0]?.discountReason).toBe('staff');
    expect(distributeDiscount(plan.lines, 0)[0]?.discountUgx).toBe(0);
  });
});

describe('item 5: a restored cart is checked against today', () => {
  it('reallocates a batch that sold out since, leaving the rest as a no-stock line', () => {
    const before = prod([batch('b1', '2027-01-31', 100)]);
    const saved = planRequest({
      prod: before,
      targetUnit: BOX,
      qty: 1,
      existing: [],
      asOfIso: TODAY,
      lineKey: key,
    }).lines;
    const after = prod([batch('b1', '2027-01-31', 30)]);
    const re = reallocateCart(saved, new Map([['p1', after]]), TODAY, key);
    expect(re.changed).toBe(true);
    expect(re.cart.some((l) => l.unallocatedNegative)).toBe(true);
    expect(
      re.cart.filter((l) => l.batchId === 'b1').reduce((a, l) => a + l.qty * l.unitBaseQty, 0),
    ).toBe(30);
    expect(total(re.cart)).toBe(30_000);
  });

  it('drops an expired batch and keeps dose, warnings and discount', () => {
    const before = prod([batch('b1', '2027-01-31', 100), batch('b2', '2028-06-30', 100)]);
    const saved = planRequest({
      prod: before,
      targetUnit: TAB,
      qty: 10,
      existing: [],
      asOfIso: TODAY,
      lineKey: key,
    }).lines.map((l) => ({
      ...l,
      dosageShorthand: '1x3x5',
      labelInstructions: 'Take 1 capsule 3 times a day for 5 days',
      labelWarnings: ['shake_well' as const],
      discountUgx: 100,
      discountReason: 'loyal',
    }));
    const after = prod([batch('b1', '2026-01-31', 100), batch('b2', '2028-06-30', 100)]);
    const re = reallocateCart(saved, new Map([['p1', after]]), TODAY, key);
    expect(re.cart.every((l) => l.batchId === 'b2')).toBe(true);
    expect(re.cart[0]?.dosageShorthand).toBe('1x3x5');
    expect(re.cart[0]?.labelWarnings).toEqual(['shake_well']);
    expect(total(re.cart)).toBe(10 * 400 - 100);
  });

  it('leaves an unchanged cart alone', () => {
    const p = prod([batch('b1', '2027-01-31', 100)]);
    const saved = planRequest({
      prod: p,
      targetUnit: TAB,
      qty: 10,
      existing: [],
      asOfIso: TODAY,
      lineKey: key,
    }).lines;
    expect(reallocateCart(saved, new Map([['p1', p]]), TODAY, key).changed).toBe(false);
  });
});

describe('item 11: labels and Set qty act on the whole request', () => {
  const lines = planRequest({
    prod: prod([batch('b1', '2027-01-31', 60), batch('b2', '2028-01-31', 200)]),
    targetUnit: BOX,
    qty: 1,
    existing: [],
    asOfIso: TODAY,
    lineKey: key,
  }).lines;

  it('dose and warnings land on every line of the request, so the label qty is what is dispensed', () => {
    const out = updateGroupMeta(lines, lineGroupKey(lines[0] as CartLine), () => ({
      dosageShorthand: '2x3x5',
      labelWarnings: ['complete_course'],
    }));
    expect(out.length).toBeGreaterThan(1);
    expect(out.every((l) => l.dosageShorthand === '2x3x5')).toBe(true);
  });

  it('a request counts as one whole number of its unit', () => {
    expect(groupQtyInUnit(lines, BOX)).toBe(1);
  });

  it('replaceGroups swaps every line of the product at the first one’s place', () => {
    const other = { ...(lines[0] as CartLine), productId: 'p2', lineKey: 'other' };
    const cart = [other, ...lines];
    const replaced = replaceGroups(
      cart,
      [lineGroupKey(lines[0] as CartLine)],
      [{ ...(lines[0] as CartLine), lineKey: 'new' }],
    );
    expect(replaced.map((l) => l.lineKey)).toEqual(['other', 'new']);
  });

  it('Set qty is offered only when the dose unit is the base unit, never for ml forms', () => {
    expect(doseUnitIsBaseUnit('capsule', 'Capsule')).toBe(true);
    expect(doseUnitIsBaseUnit('tablet', 'Tablet')).toBe(true);
    expect(doseUnitIsBaseUnit('ml', 'Bottle')).toBe(false);
    expect(doseUnitIsBaseUnit('ml', 'ml')).toBe(false);
    expect(doseUnitIsBaseUnit('tablet', 'Strip (10)')).toBe(false);
    expect(doseUnitIsBaseUnit('tablet', undefined)).toBe(false);
  });
});

describe('review R3-N9: a cart keeps the price it was quoted at', () => {
  const repriced = (p: PosProductRecord, box: number, tab: number): PosProductRecord => ({
    ...p,
    units: [
      { ...BOX, sellPriceUgx: box },
      { ...TAB, sellPriceUgx: tab },
    ],
  });

  it('reads the pack price a request was quoted at, a split pack included', () => {
    const lines = planRequest({
      prod: prod([batch('b1', '2027-01-31', 60), batch('b2', '2028-01-31', 200)]),
      targetUnit: BOX,
      qty: 2,
      existing: [],
      asOfIso: TODAY,
      lineKey: key,
    }).lines;
    expect(lines.length).toBeGreaterThan(1);
    expect(quotedPackPrice(lines, BOX)).toBe(30_000);
    expect(quotedPackPrice(lines, { baseQty: 7 })).toBe(null);
  });

  it('a restored cart keeps its price when the catalogue price changed since', () => {
    const before = prod([batch('b1', '2027-01-31', 500)]);
    const saved = planRequest({
      prod: before,
      targetUnit: BOX,
      qty: 2,
      existing: [],
      asOfIso: TODAY,
      lineKey: key,
    }).lines;
    const re = reallocateCart(saved, new Map([['p1', repriced(before, 36_000, 450)]]), TODAY, key);
    expect(re.changed).toBe(false);
    expect(total(re.cart)).toBe(60_000);
  });

  it('a batch rebuilt after a price change is still charged the quoted price', () => {
    const before = prod([batch('b1', '2027-01-31', 100)]);
    const saved = planRequest({
      prod: before,
      targetUnit: TAB,
      qty: 10,
      existing: [],
      asOfIso: TODAY,
      lineKey: key,
    }).lines;
    const after = repriced(
      prod([batch('b1', '2027-01-31', 4), batch('b2', '2028-01-31', 50)]),
      36_000,
      450,
    );
    const re = reallocateCart(saved, new Map([['p1', after]]), TODAY, key);
    expect(re.changed).toBe(true);
    expect(re.cart.map((l) => l.batchId)).toEqual(['b1', 'b2']);
    expect(re.cart.every((l) => l.unitPriceUgx === 400)).toBe(true);
    expect(total(re.cart)).toBe(4_000);
  });
});
