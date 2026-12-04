import type { BatchMergeCandidate } from '@dawa/core';
import { describe, expect, it } from 'vitest';
import { choiceKey, pendingQuestions, planGrnBatches, type PlanInput } from './batch-merge-plan.js';

const stock = (over: Partial<BatchMergeCandidate> & { id: string }): BatchMergeCandidate => ({
  productId: 'p1',
  batchNo: 'AB12',
  expiryDate: '2028-06-30',
  status: 'available',
  batchAuto: false,
  ...over,
});
const line = (over: Partial<PlanInput> & { rowKey: string }): PlanInput => ({
  productId: 'p1',
  batchNo: 'AB12',
  expiryDate: '2028-06-30',
  qtyBase: 10,
  willBeAuto: false,
  ...over,
});

describe('planGrnBatches (ADR-022)', () => {
  it('a new batch number is a new batch', () => {
    const plan = planGrnBatches(
      [line({ rowKey: 'r1', batchNo: 'ZZ9' })],
      [stock({ id: 'b1' })],
      {},
    );
    expect(plan).toEqual([{ rowKey: 'r1', action: 'new' }]);
  });

  it('the same batch and expiry adds to the batch in stock', () => {
    const plan = planGrnBatches(
      [line({ rowKey: 'r1', batchNo: 'ab-12' })],
      [stock({ id: 'b1' })],
      {},
    );
    expect(plan[0]).toMatchObject({
      action: 'existing',
      existing: { id: 'b1' },
      expiryChanged: false,
    });
  });

  it('a different expiry asks, and posting waits for the answer', () => {
    const l = line({ rowKey: 'r1', expiryDate: '2028-07-31' });
    const plan = planGrnBatches([l], [stock({ id: 'b1' })], {});
    expect(plan[0]).toMatchObject({ action: 'ask', reason: 'expiry' });
    expect(pendingQuestions(plan)).toHaveLength(1);
  });

  it('"use existing" adds to the batch and records that its expiry wins', () => {
    const l = line({ rowKey: 'r1', expiryDate: '2028-07-31' });
    const plan = planGrnBatches([l], [stock({ id: 'b1' })], { [choiceKey(l)]: 'existing' });
    expect(plan[0]).toMatchObject({
      action: 'existing',
      expiryChanged: true,
      existing: { id: 'b1' },
    });
    expect(pendingQuestions(plan)).toHaveLength(0);
  });

  it('"different batch" makes a new batch', () => {
    const l = line({ rowKey: 'r1', expiryDate: '2028-07-31' });
    const plan = planGrnBatches([l], [stock({ id: 'b1' })], { [choiceKey(l)]: 'separate' });
    expect(plan).toEqual([{ rowKey: 'r1', action: 'new' }]);
  });

  it('an answer is forgotten when the line changes (another expiry, number or product)', () => {
    const l = line({ rowKey: 'r1', expiryDate: '2028-07-31' });
    const choices = { [choiceKey(l)]: 'existing' as const };
    const changed = line({ rowKey: 'r1', expiryDate: '2028-08-31' });
    expect(planGrnBatches([changed], [stock({ id: 'b1' })], choices)[0]?.action).toBe('ask');
  });

  it('a recalled or quarantined batch can only be left alone, never added to', () => {
    const l = line({ rowKey: 'r1' });
    const plan = planGrnBatches([l], [stock({ id: 'b1', status: 'recalled' })], {
      [choiceKey(l)]: 'existing',
    });
    expect(plan[0]).toMatchObject({ action: 'ask', reason: 'status' });
    const sep = planGrnBatches([l], [stock({ id: 'b1', status: 'recalled' })], {
      [choiceKey(l)]: 'separate',
    });
    expect(sep[0]?.action).toBe('new');
  });

  it('two lines of one note for the same new batch make one batch', () => {
    const plan = planGrnBatches(
      [line({ rowKey: 'r1' }), line({ rowKey: 'r2', batchNo: 'ab 12' })],
      [],
      {},
    );
    expect(plan).toEqual([
      { rowKey: 'r1', action: 'new' },
      {
        rowKey: 'r2',
        action: 'same_note',
        withRow: 'r1',
        expiryDate: '2028-06-30',
        expiryChanged: false,
      },
    ]);
  });

  it('an automatic batch id, no batch number, no product or no quantity never merges', () => {
    const plan = planGrnBatches(
      [
        line({ rowKey: 'a', willBeAuto: true }),
        line({ rowKey: 'b', batchNo: '' }),
        line({ rowKey: 'c', productId: null }),
        line({ rowKey: 'd', qtyBase: 0 }),
      ],
      [stock({ id: 'b1' })],
      {},
    );
    expect(plan.map((p) => p.action)).toEqual(['new', 'new', 'skip', 'skip']);
  });

  it('another product with the same batch number is a different batch', () => {
    const plan = planGrnBatches(
      [line({ rowKey: 'r1', productId: 'p2' })],
      [stock({ id: 'b1' })],
      {},
    );
    expect(plan[0]?.action).toBe('new');
  });

  it('two lines for one new batch with different expiries: the answer "existing" keeps the first line\'s expiry and says so', () => {
    const a = line({ rowKey: 'r1', expiryDate: '2028-06-30' });
    const b = line({ rowKey: 'r2', expiryDate: '2028-09-30' });
    const asked = planGrnBatches([a, b], [], {});
    expect(asked[1]).toMatchObject({ action: 'ask', reason: 'expiry' });
    const plan = planGrnBatches([a, b], [], { [choiceKey(b)]: 'existing' });
    expect(plan[1]).toEqual({
      rowKey: 'r2',
      action: 'same_note',
      withRow: 'r1',
      expiryDate: '2028-06-30',
      expiryChanged: true,
    });
  });
});
