import { describe, expect, it } from 'vitest';
import { ARCHIVE_LADDER, ARCHIVE_MAX_BYTES, archiveCopy } from './archive-copy.js';

const blobOf = (n: number) => new Blob([new Uint8Array(n)]);

describe('archive copy', () => {
  it('stops at the first rung that fits', async () => {
    const tried: Array<[number, number]> = [];
    const out = await archiveCopy(blobOf(1), (_b, edge, q) => {
      tried.push([edge, q]);
      return Promise.resolve(blobOf(tried.length === 1 ? ARCHIVE_MAX_BYTES + 1 : 200_000));
    });
    expect(tried).toEqual([ARCHIVE_LADDER[0], ARCHIVE_LADDER[1]]);
    expect(out.size).toBe(200_000);
  });
  it('keeps the smallest rung when nothing fits', async () => {
    let n = 0;
    const out = await archiveCopy(blobOf(1), () =>
      Promise.resolve(blobOf(ARCHIVE_MAX_BYTES + 100 - (n += 1))),
    );
    expect(n).toBe(ARCHIVE_LADDER.length);
    expect(out.size).toBe(ARCHIVE_MAX_BYTES + 100 - ARCHIVE_LADDER.length);
  });
});
