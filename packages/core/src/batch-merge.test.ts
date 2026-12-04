import { describe, expect, it } from 'vitest';
import {
  decideBatchMerge,
  mergedCostPerBaseUnit,
  type BatchMergeCandidate,
} from './batch-merge.js';

const b = (over: Partial<BatchMergeCandidate> & { id: string }): BatchMergeCandidate => ({
  productId: 'p1',
  batchNo: 'AB-12',
  expiryDate: '2028-06-30',
  status: 'available',
  batchAuto: false,
  ...over,
});
const line = { productId: 'p1', batchNo: 'ab 12', expiryDate: '2028-06-30' };

describe('decideBatchMerge (ADR-022)', () => {
  it('a new number is a new batch', () => {
    expect(decideBatchMerge([b({ id: 'b1' })], { ...line, batchNo: 'AB-13' })).toEqual({
      kind: 'new',
    });
    expect(decideBatchMerge([], line)).toEqual({ kind: 'new' });
  });

  it('the same number (case, spaces and dashes ignored) and expiry adds to the batch', () => {
    expect(decideBatchMerge([b({ id: 'b1' })], line)).toEqual({ kind: 'merge', batchId: 'b1' });
    expect(
      decideBatchMerge([b({ id: 'b1', batchNo: 'AB12' })], { ...line, batchNo: 'Batch No: ab-12' }),
    ).toEqual({
      kind: 'merge',
      batchId: 'b1',
    });
  });

  it('another product, or an empty number, never merges', () => {
    expect(decideBatchMerge([b({ id: 'b1', productId: 'p2' })], line)).toEqual({ kind: 'new' });
    expect(decideBatchMerge([b({ id: 'b1', batchNo: '' })], { ...line, batchNo: '' })).toEqual({
      kind: 'new',
    });
  });

  it('a different expiry is a conflict staff must resolve', () => {
    const r = decideBatchMerge([b({ id: 'b1' })], { ...line, expiryDate: '2028-07-31' });
    expect(r).toMatchObject({ kind: 'expiry_conflict', existing: { id: 'b1' } });
  });

  it('a batch that is not available is a status conflict, not a merge', () => {
    const r = decideBatchMerge([b({ id: 'b1', status: 'recalled' })], line);
    expect(r).toMatchObject({
      kind: 'status_conflict',
      existing: { id: 'b1', status: 'recalled' },
    });
  });

  it('an automatic batch id is never merged, on either side', () => {
    expect(
      decideBatchMerge([b({ id: 'b1', batchNo: 'NB-S1-20261202-1', batchAuto: true })], {
        ...line,
        batchNo: 'NB-S1-20261202-1',
      }),
    ).toEqual({ kind: 'new' });
    expect(decideBatchMerge([b({ id: 'b1' })], { ...line, batchAuto: true })).toEqual({
      kind: 'new',
    });
  });

  it('with older duplicates, the oldest available one with the same expiry wins, on every device', () => {
    const dupes = [b({ id: 'b3' }), b({ id: 'b1', status: 'quarantined' }), b({ id: 'b2' })];
    expect(decideBatchMerge(dupes, line)).toEqual({ kind: 'merge', batchId: 'b2' });
  });
});

describe('mergedCostPerBaseUnit', () => {
  it('is the weighted average, rounded half up', () => {
    expect(mergedCostPerBaseUnit(100, 100, 160, 50)).toBe(120);
    expect(mergedCostPerBaseUnit(100, 1, 101, 1)).toBe(101); // 100.5 rounds up
  });
  it('an unknown old cost takes the new one; an empty receipt changes nothing', () => {
    expect(mergedCostPerBaseUnit(0, 100, 160, 50)).toBe(160);
    expect(mergedCostPerBaseUnit(100, 0, 160, 50)).toBe(160);
    expect(mergedCostPerBaseUnit(100, 100, 160, 0)).toBe(100);
  });
});
