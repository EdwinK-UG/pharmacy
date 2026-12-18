import type { DraftInvoiceLine, MatchableProduct } from '@dawa/ingest';
import { describe, expect, it } from 'vitest';
import { applyCloudPicks, planCloudMatch } from './cloud-match.js';

const product = (
  id: string,
  brandName: string,
  strength: string,
  over: Partial<MatchableProduct> = {},
): MatchableProduct => ({
  id,
  brandName,
  genericName: null,
  strength,
  dosageForm: 'capsule',
  barcodes: [],
  units: [
    { level: 'base', baseQty: 1, name: 'Capsule' },
    { level: 'pack', baseQty: 100, name: 'Box' },
  ],
  ...over,
});

const catalogue = [
  product('p-amox500', 'Amoxicillin', '500 mg'),
  product('p-amox250', 'Amoxicillin', '250 mg'),
  product('p-para', 'Paracetamol', '500 mg', { dosageForm: 'tablet' }),
];

const line = (over: Partial<DraftInvoiceLine>): DraftInvoiceLine => ({
  lineIndex: 0,
  rowId: 'r1',
  description: 'AMOXICILLIN 500MG CAPS',
  packText: '10x10',
  packBaseQty: 100,
  batchNo: 'B1',
  expiryDate: '2028-09-30',
  invoicedQty: 5,
  receivedQty: 5,
  freeQty: 0,
  unitCostUgx: 12000,
  lineTotalUgx: 60000,
  verified: false,
  ...over,
});

describe('cloud reading Max: product match on the till', () => {
  it("asks only about unsettled lines, with the product search's own candidates and no prices", () => {
    const lines = [
      line({ rowId: 'r1', description: 'AMOXYCILIN CAPS' }),
      line({ rowId: 'r2', matchedProductId: 'p-para', matchSource: 'alias', matchScore: 1 }),
      line({ rowId: 'r3', verified: true }),
      line({ rowId: 'r4', description: 'ZZZZ UNKNOWN THING' }),
    ];
    const plan = planCloudMatch({ lines, fromIndex: 0, catalogue, aliases: [], supplierId: null });
    expect(plan.lines.map((l) => l.line)).toEqual([1]);
    const sent = JSON.stringify(plan.lines);
    expect(sent).toContain('p-amox500');
    expect(sent).not.toContain('12000');
    expect(sent).not.toContain('B1');
    expect(plan.lines[0]?.candidates.length).toBeLessThanOrEqual(5);
    expect(plan.lines[0]?.candidates[0]?.packs).toEqual(['Capsule of 1', 'Box of 100']);
  });

  it('sets the picked product, clears a weak match on "none", and leaves ticked rows alone', () => {
    const lines = [
      line({ rowId: 'r1', description: 'AMOXYCILIN CAPS' }),
      line({
        rowId: 'r2',
        description: 'AMOXYCILIN 250',
        matchedProductId: 'p-amox250',
        matchSource: 'fuzzy',
        matchScore: 0.6,
      }),
    ];
    const plan = planCloudMatch({ lines, fromIndex: 0, catalogue, aliases: [], supplierId: null });
    expect(plan.lines.map((l) => l.line)).toEqual([1, 2]);
    const out = applyCloudPicks(lines, plan, [
      { line: 1, pick: 'p-amox500', reason: 'same strength' },
      { line: 2, pick: null, reason: 'strength differs' },
    ]);
    expect(out.lines[0]).toMatchObject({
      matchedProductId: 'p-amox500',
      matchSource: 'cloud',
      matchNote: 'same strength',
    });
    expect(out.lines[0]?.matchedUnitLevel).toBeTruthy();
    expect(out.lines[1]).toMatchObject({ matchedProductId: null, matchSource: null });
    expect(out.lines[1]?.matchNote).toContain('strength differs');
    expect(out).toMatchObject({ picked: 1, cleared: 1 });

    const ticked = lines.map((l) => ({ ...l, verified: true }));
    expect(
      applyCloudPicks(ticked, plan, [{ line: 1, pick: 'p-amox500', reason: '' }]).lines,
    ).toEqual(ticked);
  });
});
