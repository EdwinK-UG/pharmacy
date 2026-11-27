import { describe, expect, it } from 'vitest';
import {
  checkBatchSellable,
  SafetyBlockError,
  selectFefoBatches,
  type BatchCandidate,
} from './fefo.js';
import {
  addUgx,
  formatUgx,
  mulUgx,
  percentBpsUgx,
  roundUgx,
  subUgx,
  sumUgx,
  ugx,
  ZERO_UGX,
} from './money.js';
import {
  assertUnitSplittable,
  baseQty,
  composeMixedUnits,
  costPerBaseUnitUgx,
  decomposeBaseUnits,
  toBaseUnits,
  type ProductUnitLevel,
} from './units.js';

describe('@dawa/core money helpers (integer UGX)', () => {
  it('performs exact integer UGX arithmetic and rejects floats', () => {
    expect(addUgx(ugx(1500), ugx(2500))).toBe(4000);
    expect(subUgx(ugx(5000), ugx(1200))).toBe(3800);
    expect(mulUgx(ugx(750), 12)).toBe(9000);
    expect(sumUgx([ugx(1000), ugx(2500), ugx(500)])).toBe(4000);
    expect(formatUgx(ugx(25000))).toBe('UGX 25,000');

    expect(() => ugx(10.5)).toThrow(RangeError);
    expect(() => mulUgx(ugx(1000), 1.5)).toThrow(RangeError);
  });

  it('computes basis-point discounts and UGX step rounding without floats', () => {
    // 10% of 1,250 = 125; 15% of 333 = 49.95 -> 50 (half-up)
    expect(percentBpsUgx(ugx(1250), 1000)).toBe(125);
    expect(percentBpsUgx(ugx(333), 1500)).toBe(50);

    expect(roundUgx(ugx(1234), 0)).toEqual({ rounded: 1234, roundingDelta: ZERO_UGX });
    expect(roundUgx(ugx(1225), 50)).toEqual({ rounded: 1250, roundingDelta: 25 });
    expect(roundUgx(ugx(1224), 50)).toEqual({ rounded: 1200, roundingDelta: -24 });
    expect(roundUgx(ugx(1250), 100)).toEqual({ rounded: 1300, roundingDelta: 50 });
    expect(roundUgx(ugx(1750), 500)).toEqual({ rounded: 2000, roundingDelta: 250 });
  });
});

describe('@dawa/core UoM base-unit maths', () => {
  const boxLevel: ProductUnitLevel = {
    level: 'box',
    name: 'Box (100)',
    baseQty: baseQty(100),
    sellPrice: ugx(20000),
    splittable: true,
  };
  const stripLevel: ProductUnitLevel = {
    level: 'strip',
    name: 'Strip (10)',
    baseQty: baseQty(10),
    sellPrice: ugx(2500),
    splittable: true,
  };
  const tabLevel: ProductUnitLevel = {
    level: 'tablet',
    name: 'Tablet',
    baseQty: baseQty(1),
    sellPrice: ugx(300),
    splittable: false,
  };
  const levels: ProductUnitLevel[] = [boxLevel, stripLevel, tabLevel];

  it('converts, decomposes, and composes mixed units in base units', () => {
    expect(toBaseUnits(3, boxLevel)).toBe(300);
    expect(decomposeBaseUnits(baseQty(347), levels)).toEqual([
      { level: 'box', name: 'Box (100)', qty: 3 },
      { level: 'strip', name: 'Strip (10)', qty: 4 },
      { level: 'tablet', name: 'Tablet', qty: 7 },
    ]);
    expect(
      composeMixedUnits([
        { qty: 3, unit: boxLevel },
        { qty: 4, unit: stripLevel },
        { qty: 7, unit: tabLevel },
      ]),
    ).toBe(347);
    expect(costPerBaseUnitUgx(ugx(18500), baseQty(100))).toBe(185);
  });

  it('prevents breaking non-splittable units such as bottles', () => {
    const bottleLevel: ProductUnitLevel = {
      level: 'bottle',
      name: 'Bottle 100ml',
      baseQty: baseQty(100),
      sellPrice: ugx(8000),
      splittable: false,
    };
    const mlLevel: ProductUnitLevel = {
      level: 'ml',
      name: '1ml',
      baseQty: baseQty(1),
      sellPrice: ugx(100),
      splittable: false,
    };
    const syrupLevels: ProductUnitLevel[] = [bottleLevel, mlLevel];
    expect(() => assertUnitSplittable(mlLevel, syrupLevels)).toThrow(/non-splittable/i);
    expect(() => assertUnitSplittable(bottleLevel, syrupLevels)).not.toThrow();
    expect(() => assertUnitSplittable(tabLevel, levels)).not.toThrow();
  });
});

describe('@dawa/core FEFO selection & built-in safety blocks', () => {
  const today = '2026-11-27';

  const makeBatch = (overrides: Partial<BatchCandidate> & { id: string }): BatchCandidate => ({
    productId: 'prod-amox',
    batchNo: overrides.id,
    expiryDate: '2027-06-30',
    status: 'available',
    qtyBase: baseQty(50),
    costPerBaseUnit: ugx(150),
    ...overrides,
  });

  it('selects earliest-expiring sellable batches first and skips expired/recalled/quarantined', () => {
    const batches: BatchCandidate[] = [
      makeBatch({ id: 'b-expired', expiryDate: '2026-10-31', qtyBase: baseQty(100) }),
      makeBatch({
        id: 'b-recalled',
        expiryDate: '2027-01-31',
        status: 'recalled',
        qtyBase: baseQty(100),
      }),
      makeBatch({
        id: 'b-quarantined',
        expiryDate: '2027-02-28',
        status: 'quarantined',
        qtyBase: baseQty(100),
      }),
      makeBatch({ id: 'b-later', expiryDate: '2027-12-31', qtyBase: baseQty(40) }),
      makeBatch({ id: 'b-soonest', expiryDate: '2027-03-31', qtyBase: baseQty(25) }),
    ];

    const res = selectFefoBatches(batches, baseQty(40), today);
    expect(res.shortfallBase).toBe(0);
    expect(res.allocations.map((a) => ({ id: a.batchId, qty: a.qtyBase }))).toEqual([
      { id: 'b-soonest', qty: 25 },
      { id: 'b-later', qty: 15 },
    ]);
  });

  it('unconditionally blocks override selection of expired, recalled, or quarantined batches', () => {
    const expBatch = makeBatch({ id: 'b-exp', expiryDate: '2026-11-26' });
    const batches: BatchCandidate[] = [
      expBatch,
      makeBatch({ id: 'b-rec', status: 'recalled' }),
      makeBatch({ id: 'b-qua', status: 'quarantined' }),
    ];

    expect(checkBatchSellable(expBatch, today)).toEqual({ sellable: false, reason: 'expired' });
    expect(() =>
      selectFefoBatches(batches, baseQty(5), today, { overrideBatchId: 'b-exp' }),
    ).toThrow(SafetyBlockError);
    expect(() =>
      selectFefoBatches(batches, baseQty(5), today, { overrideBatchId: 'b-rec' }),
    ).toThrow(SafetyBlockError);
    expect(() =>
      selectFefoBatches(batches, baseQty(5), today, { overrideBatchId: 'b-qua' }),
    ).toThrow(SafetyBlockError);
  });
});
