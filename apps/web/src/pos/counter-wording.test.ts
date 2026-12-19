import { describe, expect, it } from 'vitest';
import {
  pickAlternative,
  priceUnitWording,
  recheckNotice,
  stockWording,
  unitWordFor,
} from './counter-wording.js';
import type { PosProductRecord, PosUnitOption } from './RetailPos.js';

const unit = (level: string, name: string, base: number, price: number): PosUnitOption => ({
  level,
  name,
  baseQty: base,
  sellPriceUgx: price,
  splittable: true,
});

const product = (over: Partial<PosProductRecord> & { id: string }): PosProductRecord => ({
  brandName: over.id,
  genericId: 'gen-amox',
  genericName: 'Amoxicillin',
  synonyms: [],
  strengthValue: '500',
  strengthUnit: 'mg',
  dosageForm: 'capsule',
  regClass: 'POM',
  units: [unit('box', 'Box (100)', 100, 30_000), unit('capsule', 'Capsule', 1, 400)],
  barcodes: [],
  batches: [],
  totalSellableBase: 100,
  ...over,
});

describe('counter wording (review R3-S8)', () => {
  it('names the unit the way a counter assistant says it', () => {
    expect(unitWordFor('Tablet', 1)).toBe('tablet');
    expect(unitWordFor('Tablet', 1200)).toBe('tablets');
    expect(unitWordFor('Strip (10)', 3)).toBe('strips');
    expect(unitWordFor('Bottle', 8)).toBe('bottles');
    expect(unitWordFor('ml', 500)).toBe('ml');
    expect(unitWordFor('Sachets', 4)).toBe('sachets');
    expect(unitWordFor('', 2)).toBe('units');
  });

  it('spells -y, -ch and -x units as English does, as labels do (review of #189)', () => {
    expect(unitWordFor('Suppository', 2)).toBe('suppositories');
    expect(unitWordFor('Suppository', 1)).toBe('suppository');
    expect(unitWordFor('Patch', 4)).toBe('patches');
    expect(unitWordFor('Box (100)', 3)).toBe('boxes');
    expect(unitWordFor('', 1)).toBe('unit');
  });

  it('a cart coming back says what changed: prices, stock, both or nothing', () => {
    expect(recheckNotice({ repriced: false, restocked: false }, 'parked')).toBe(null);
    expect(recheckNotice({ repriced: true, restocked: false }, 'parked')).toBe(
      "Prices changed since this cart was parked: it now has today's prices.",
    );
    expect(recheckNotice({ repriced: false, restocked: true }, 'saved')).toBe(
      'Stock changed since this cart was saved: its batches were checked again.',
    );
    expect(recheckNotice({ repriced: true, restocked: true }, 'saved')).toMatch(
      /^Prices changed .* Stock changed /,
    );
  });

  it('stock is counted in the smallest unit, with thousands separators, never "base"', () => {
    const p = product({ id: 'p1', totalSellableBase: 1200 });
    expect(stockWording(p)).toBe('1,200 capsules in stock');
    expect(stockWording({ ...p, totalSellableBase: 1 })).toBe('1 capsule in stock');
    expect(stockWording({ ...p, totalSellableBase: 0 })).toBe('Out of stock');
    expect(stockWording({ ...p, totalSellableBase: -3 })).toBe('Out of stock');
    expect(stockWording(p)).not.toMatch(/base/);
  });

  it('a price names the pack it is for', () => {
    expect(priceUnitWording('Box (100)')).toBe('box (100)');
    expect(priceUnitWording('Tablet')).toBe('tablet');
    expect(priceUnitWording(undefined)).toBe('unit');
  });
});

describe('the alternative for an out-of-stock product (review R3-N10)', () => {
  const target = product({ id: 'gone', totalSellableBase: 0 });

  it('is the best-stocked product of the same generic and form', () => {
    const products = [
      target,
      product({ id: 'few', totalSellableBase: 20 }),
      product({ id: 'many', totalSellableBase: 900 }),
      product({ id: 'syrup', dosageForm: 'syrup', totalSellableBase: 5_000 }),
      product({ id: 'other', genericId: 'gen-pcm', totalSellableBase: 5_000 }),
    ];
    expect(pickAlternative(target, products)?.id).toBe('many');
  });

  it('between products with as much stock, the cheapest per smallest unit', () => {
    const products = [
      product({ id: 'dear', totalSellableBase: 300 }),
      product({
        id: 'cheap',
        totalSellableBase: 300,
        units: [unit('box', 'Box (100)', 100, 25_000), unit('capsule', 'Capsule', 1, 300)],
      }),
    ];
    expect(pickAlternative(target, products)?.id).toBe('cheap');
  });

  it('none when nothing else of that generic is in stock, or the product has no generic', () => {
    expect(pickAlternative(target, [target, product({ id: 'x', totalSellableBase: 0 })])).toBe(
      null,
    );
    const noGeneric = product({ id: 'ng', genericId: null, totalSellableBase: 0 });
    expect(
      pickAlternative(noGeneric, [product({ id: 'y', genericId: null, totalSellableBase: 50 })]),
    ).toBe(null);
  });
});
