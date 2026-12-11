import { cleanMoveInBundle, readMoveInSpreadsheet } from '@dawa/ingest/legacy';
import { describe, expect, it } from 'vitest';
import {
  buildMoveInPlanInput,
  createInitialReviewState,
  evaluateReview,
  readProblemsText,
} from './model.js';

/**
 * Review R5-M1 in the move-in review: a stock row whose quantity could not be read is shown, in
 * plain words, and holds the move-in until the owner types the quantity or leaves the row out.
 * Synthetic data only.
 */
const CSV = [
  'Product name,Form / type,Sell price,Quantity,Expiry',
  'Zentamol,Tablet,1000,12 tabs,2027-06-30',
  'Aurexol,Tablet,500,1O,2027-06-30',
  'Kovarin,Syrup,3000,#VALUE!,2027-06-30',
  'Lumetra,Tablet,800,,2027-06-30',
].join('\n');

async function review() {
  const bundle = await readMoveInSpreadsheet(
    { kind: 'csv', text: CSV },
    { fileName: 'units.csv', asOf: '2026-12-01T15:00:00.000Z' },
  );
  const cleaned = await cleanMoveInBundle(bundle);
  return { cleaned, state: createInitialReviewState(cleaned) };
}

describe('move-in review: rows whose quantity could not be read (R5-M1)', () => {
  it('says how many rows could not be read, in plain words', async () => {
    const { cleaned } = await review();
    expect(readProblemsText(cleaned.summary)).toBe(
      '2 rows could not be read: type the quantity, or leave them out.',
    );
    expect(readProblemsText({ ...cleaned.summary, unreadableQuantityRows: 1 })).toBe(
      '1 row could not be read: type the quantity, or leave it out.',
    );
    expect(readProblemsText({ ...cleaned.summary, unreadableQuantityRows: 0 })).toBeNull();
  });

  it('holds the move-in until the owner types the quantity, then brings it in', async () => {
    const { cleaned, state } = await review();
    const first = evaluateReview(cleaned, state);
    const group = first.groups.find((g) => g.key === 'unreadable_quantity');
    expect(group?.label).toBe('Quantity could not be read');
    expect(group?.lotKeys).toHaveLength(2);
    expect(first.isBlocked).toBe(true);

    const typed = {
      ...state,
      lotEdits: Object.fromEntries((group?.lotKeys ?? []).map((k, i) => [k, { quantity: 7 + i }])),
    };
    const after = evaluateReview(cleaned, typed);
    // Typed rows stay where they are, ticked (PR #170 review), and no longer hold the move-in.
    const done = after.groups.find((g) => g.key === 'unreadable_quantity');
    expect(done?.count).toBe(0);
    expect(done?.resolvedIds).toEqual(group?.lotKeys);
    expect(after.lotsNeedingAttention).toBe(0);
    expect(after.isBlocked).toBe(false);
    const plan = buildMoveInPlanInput(cleaned, typed, '2026-12-01T15:00:00.000Z');
    expect(plan.lots.map((l) => l.quantity).sort()).toEqual([12, 7, 8].sort());
  });

  it('a row being typed in never moves: it stays in its group, in place, until the review closes (PR #170 review)', async () => {
    const { cleaned, state } = await review();
    const first = evaluateReview(cleaned, state);
    const keys = first.groups.find((g) => g.key === 'unreadable_quantity')?.lotKeys ?? [];
    expect(keys).toHaveLength(2);
    const [k0, k1] = keys as [string, string];
    // First keystroke "1": already a valid quantity. The row must not leave (the next keystroke
    // would land in the row below).
    const one = evaluateReview(cleaned, { ...state, lotEdits: { [k0]: { quantity: 1 } } });
    const g1 = one.groups.find((g) => g.key === 'unreadable_quantity');
    expect(g1?.lotKeys).toEqual([k0, k1]);
    expect(g1?.resolvedIds).toEqual([k0]);
    expect(g1?.count).toBe(1);
    // A "0" typed first is not a quantity yet, but the row stays in the same group too.
    const zero = evaluateReview(cleaned, { ...state, lotEdits: { [k1]: { quantity: 0 } } });
    expect(zero.groups.find((g) => g.key === 'unreadable_quantity')?.lotKeys).toEqual([k0, k1]);
    expect(zero.groups.find((g) => g.key === 'fractional_quantity')).toBeUndefined();
    expect(zero.isBlocked).toBe(true);
  });

  it('a sell price being typed stays in place the same way', async () => {
    const bundle = await readMoveInSpreadsheet(
      {
        kind: 'csv',
        text: [
          'Product name,Form / type,Sell price,Quantity,Expiry',
          'Zentamol,Tablet,,5,2027-06-30',
          'Aurexol,Tablet,,6,2027-06-30',
        ].join('\n'),
      },
      { fileName: 'prices.csv', asOf: '2026-12-01T15:00:00.000Z' },
    );
    const cleaned = await cleanMoveInBundle(bundle);
    const state = createInitialReviewState(cleaned);
    const ids = evaluateReview(cleaned, state).groups.find(
      (g) => g.key === 'no_selling_price',
    )?.productIds;
    expect(ids).toHaveLength(2);
    const [p0] = ids as [string, string];
    // First keystroke "1" is already a valid price: the row stays, ticked, in its place.
    const one = evaluateReview(cleaned, {
      ...state,
      productEdits: { [p0]: { sellPriceUgx: 1 } },
    });
    const g = one.groups.find((x) => x.key === 'no_selling_price');
    expect(g?.productIds).toEqual(ids);
    expect(g?.resolvedIds).toEqual([p0]);
    expect(g?.count).toBe(1);
  });
});
