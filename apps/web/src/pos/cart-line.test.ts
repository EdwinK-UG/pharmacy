import { describe, expect, it } from 'vitest';
import { buildCartLine } from './cart-line.js';

const PROD = {
  id: 'p-amox',
  brandName: 'Amoxyl',
  strengthValue: '500',
  strengthUnit: 'mg',
  dosageForm: 'capsule',
};
const STRIP = {
  level: 'strip',
  name: 'Strip (10)',
  baseQty: 10,
  sellPriceUgx: 8500,
  splittable: true,
};

describe('buildCartLine keeps the label meta when a line is rebuilt (M09 carry-over)', () => {
  const previous = {
    dosageShorthand: '1x3x5',
    labelInstructions: 'Take 1 capsule 3 times a day for 5 days',
    suggestedBaseQty: 15,
    labelWarnings: ['shake_well', 'complete_course'] as ('shake_well' | 'complete_course')[],
  };

  it('carries the ticked label warnings, dose shorthand and instructions over a reallocation', () => {
    // The same call RetailPos makes for every allocation when the quantity, unit or batch changes,
    // including each line of a FEFO split.
    const lines = [
      { batchId: 'b-early', batchNo: 'EARLY', expiryDate: '2027-01-31', qty: 2 },
      { batchId: 'b-late', batchNo: 'LATE', expiryDate: '2028-01-31', qty: 1 },
    ].map((b, i) =>
      buildCartLine({
        lineKey: `k${String(i)}`,
        prod: PROD,
        unit: STRIP,
        qty: b.qty,
        batch: { ...b, costBaseUgx: 200 },
        unallocatedNegative: false,
        preserved: previous,
      }),
    );
    for (const l of lines) {
      expect(l.labelWarnings).toEqual(['shake_well', 'complete_course']);
      expect(l.dosageShorthand).toBe('1x3x5');
      expect(l.labelInstructions).toBe('Take 1 capsule 3 times a day for 5 days');
      expect(l.suggestedBaseQty).toBe(15);
    }
    // each line gets its own copy: ticking a warning on one split line cannot change the other
    expect(lines[0]?.labelWarnings).not.toBe(lines[1]?.labelWarnings);
    expect(lines.map((l) => l.batchNo)).toEqual(['EARLY', 'LATE']);
  });

  it('a brand new line has no warnings of its own (the "keep out of reach" line is always added at print time)', () => {
    const l = buildCartLine({
      lineKey: 'k',
      prod: PROD,
      unit: STRIP,
      qty: 1,
      batch: { batchId: 'b', batchNo: 'B', expiryDate: '2028-01-31', costBaseUgx: 200 },
      unallocatedNegative: false,
      preserved: undefined,
    });
    expect(l).not.toHaveProperty('labelWarnings');
    expect(l.dosageShorthand).toBe('');
    expect(l.strengthLabel).toBe('500 mg');
    expect(l.discountUgx).toBe(0);
  });
});
