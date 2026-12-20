import { describe, expect, it } from 'vitest';
import { DEFAULT_READER_FLAGS, rereadFromTokens } from '@dawa/ingest';
import { parseLayoutRows } from './multi-layout.js';

describe('multi-layout offline draft', () => {
  const row = ['Sample 10mg', 2, '0012', '2028-02', 1250, 2500, []];
  it('retains codes and month end without approving stock', () => {
    const lines = parseLayoutRows([row]);
    expect(lines[0]).toMatchObject({
      batchNo: '0012',
      expiryDate: '2028-02-29',
      verified: false,
      arithmetic: 'ok',
    });
  });
  it('preserves the printed total on a mismatch', () => {
    expect(parseLayoutRows([['Demo', 2, 'AB', '2029-03', 40, 100, []]])[0]).toMatchObject({
      arithmetic: 'mismatch',
      lineTotalUgx: 100,
    });
  });
  it('rejects incomplete, fractional and malformed output as a whole', () => {
    for (const v of [null, undefined, Infinity, -1, 2.5, '20']) {
      expect(parseLayoutRows([row, ['Demo', v, null, null, 100, 200, []]])).toEqual([]);
    }
  });
  it('keeps previous pages, renumbers lines, and marks every cell for review', () => {
    const page = { tokens: [], width: 800, layoutRows: parseLayoutRows([row]) };
    const result = rereadFromTokens([page, page], { flags: DEFAULT_READER_FLAGS });
    expect(result.lines.map((l) => l.lineIndex)).toEqual([0, 1]);
    expect(result.totalUgx).toBe(5000);
    expect(result.confidences).toHaveLength(16);
    expect(result.confidences.every((c) => c.confidence <= 0.5)).toBe(true);
  });
});
