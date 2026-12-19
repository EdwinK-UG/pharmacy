import { afterEach, describe, expect, it, vi } from 'vitest';
import { localDateTimeToUtcMs } from './expiry.js';
import { readDumpEntries } from './sql-dump.js';

/**
 * T27 (PR #193 review): the equality tests hold the results to what the old reader gave; these
 * hold the shape of the work, so undoing a speed fix fails a test. They count work, never time,
 * so a slow machine cannot fail them. Synthetic data only.
 */

/** A dump of `rows` short rows in one table, in INSERTs of 500 rows. */
function bigDump(rows: number): Uint8Array<ArrayBuffer> {
  const parts: string[] = ['CREATE TABLE `t1` (`a` int, `b` varchar(20));\n'];
  for (let start = 0; start < rows; start += 500) {
    const values: string[] = [];
    for (let i = start; i < Math.min(rows, start + 500); i++) {
      values.push(`(${String(i)},'Zentamol ${String(i % 97)}')`);
    }
    parts.push(`INSERT INTO \`t1\` VALUES ${values.join(',')};\n`);
  }
  return new TextEncoder().encode(parts.join(''));
}

/** A Blob that counts the slices read from it. */
class CountingBlob extends Blob {
  slices = 0;
  override slice(start?: number, end?: number, contentType?: string): Blob {
    this.slices += 1;
    return super.slice(start, end, contentType);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the dump reader does its work in large pieces (T27 PERF-10, PERF-1)', () => {
  it('reads a 10 MB Blob in 4 MB slices and hands rows over about 1,000 at a time', async () => {
    const rows = 450_000;
    const bytes = bigDump(rows);
    expect(bytes.byteLength).toBeGreaterThan(10_000_000);
    const blob = new CountingBlob([bytes]);
    let seen = 0;
    let batches = 0;
    for await (const batch of readDumpEntries(blob, { tables: new Set(['t1']) })) {
      batches += 1;
      for (const entry of batch) if (entry.kind === 'row') seen += 1;
    }
    expect(seen).toBe(rows);
    // PERF-10: 64 KB slices would be about 160 reads.
    expect(blob.slices).toBeLessThanOrEqual(Math.ceil(bytes.byteLength / (4 * 1024 * 1024)) + 1);
    // PERF-1: one hand-over per row would be 450,000.
    expect(batches).toBeLessThanOrEqual(rows / 1000 + 2);
  }, 60_000);
});

describe('sale times in the same hour share one time-zone lookup (T27 PERF-2)', () => {
  it('asks the platform for an offset a few times per hour, not twice per sale time', () => {
    const lookups = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    const times = 10_000;
    for (let i = 0; i < times; i++) {
      // 10 hours of one day that no other test in this file reads.
      const ms = localDateTimeToUtcMs(2031, 7, 9, i % 10, (i * 7) % 60, i % 60, 'Africa/Kampala');
      expect(ms).not.toBeNull();
    }
    // Without the memo: two lookups per time, 20,000.
    expect(lookups.mock.calls.length).toBeLessThan(200);
  });
});
