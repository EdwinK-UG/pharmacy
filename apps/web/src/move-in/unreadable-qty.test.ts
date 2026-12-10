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
    expect(after.groups.find((g) => g.key === 'unreadable_quantity')).toBeUndefined();
    expect(after.isBlocked).toBe(false);
    const plan = buildMoveInPlanInput(cleaned, typed, '2026-12-01T15:00:00.000Z');
    expect(plan.lots.map((l) => l.quantity).sort()).toEqual([12, 7, 8].sort());
  });
});
