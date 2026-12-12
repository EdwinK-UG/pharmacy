import v8 from 'node:v8';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { utf8 } from './bytes.js';
import { BackupFormatError } from './errors.js';
import { parseSnapshot, SNAPSHOT_FORMAT, SNAPSHOT_FORMAT_VERSION } from './snapshot.js';

/**
 * R2 (backup, SHOULD): a restore needed about 540 MB more memory on a 51,812-op ledger, which
 * risks a crash on a 4 GB PC. Reading the backup kept it a second time as one long text and a
 * third time as arrays of every row; a restore now reads the rows a chunk at a time.
 */

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;

function heapAfterGc(): number {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
}

const COLUMNS = ['id', 'brand_name', 'notes', 'qty'];

/** A snapshot with one plain table of `rows` rows (no ops, so no op types to check). */
function syntheticSnapshot(rows: number, edit?: (lines: string[]) => void): Uint8Array {
  const meta = {
    t: 'meta',
    format: SNAPSHOT_FORMAT,
    formatVersion: SNAPSHOT_FORMAT_VERSION,
    tables: { products: { columns: COLUMNS, rows } },
    opTypes: [],
  };
  const lines = [
    JSON.stringify(meta),
    JSON.stringify({ t: 'table', name: 'products', columns: COLUMNS }),
  ];
  for (let i = 0; i < rows; i += 1) {
    lines.push(
      JSON.stringify([
        `prd-${String(i).padStart(8, '0')}`,
        `Paracetamol 500 mg tablets, pack ${String(i)}`,
        // Not all plain ASCII: the old reader then held the text at two bytes a character.
        `Shelf B${String(i % 40)}, keep below 25 °C, away from light and moisture`,
        i,
      ]),
    );
  }
  edit?.(lines);
  return utf8(lines.join('\n'));
}

describe('reading a backup to restore it (R2: restore memory)', () => {
  it('does not hold the backup a second time once it has been read', () => {
    const plaintext = syntheticSnapshot(30_000);
    const before = heapAfterGc();
    const snap = parseSnapshot(plaintext);
    const kept = heapAfterGc() - before;
    // The old reader kept every row as arrays: about twice the backup's own size. Now only where
    // each row starts and ends is kept (8 bytes a row).
    expect(kept).toBeLessThan(plaintext.length / 5);
    expect(snap.tables.get('products')?.rowCount).toBe(30_000);
  });

  it('gives back the same rows a chunk at a time as all at once', () => {
    const plaintext = syntheticSnapshot(2_500);
    const chunked = [...(parseSnapshot(plaintext).tables.get('products')?.chunks(1_000) ?? [])];
    expect(chunked.map((c) => c.length)).toEqual([1_000, 1_000, 500]);
    const all = parseSnapshot(plaintext).tables.get('products')?.rows;
    expect(chunked.flat()).toEqual(all);
    expect(all?.[2_499]).toEqual([
      'prd-00002499',
      'Paracetamol 500 mg tablets, pack 2499',
      'Shelf B19, keep below 25 °C, away from light and moisture',
      2_499,
    ]);
  });

  it('still refuses a damaged row when the backup is read, before anything is restored', () => {
    const narrow = syntheticSnapshot(100, (lines) => {
      lines[50] = JSON.stringify(['prd-x', 'too few']);
    });
    expect(() => parseSnapshot(narrow)).toThrow(/a row has the wrong width/);
    const broken = syntheticSnapshot(100, (lines) => {
      lines[70] = '["prd-x", "cut off';
    });
    expect(() => parseSnapshot(broken)).toThrow();
    const short = syntheticSnapshot(100, (lines) => {
      lines.pop();
    });
    expect(() => parseSnapshot(short)).toThrow(BackupFormatError);
    expect(() => parseSnapshot(short)).toThrow(/missing rows/);
  });
});
