import { cleanMoveInBundle, readMoveInSpreadsheet } from '@dawa/ingest/legacy';
import { describe, expect, it } from 'vitest';
import { noStockRowsText } from './model.js';

/**
 * The move-in review says how many stock rows were left out because they hold no stock (a
 * quantity of 0 or an empty quantity cell), so the owner sees why fewer batches come in than the
 * file has rows. Synthetic data only.
 */
const CSV = [
  'Product name,Form / type,Sell price,Quantity,Expiry',
  'Zentamol,Tablet,1000,12,2027-06-30',
  'Aurexol,Tablet,500,0,2027-06-30',
  'Kovarin,Syrup,3000,0,2027-06-30',
  'Lumetra,Tablet,800,,2027-06-30',
].join('\n');

describe('move-in review: rows with no stock', () => {
  it('counts the rows with quantity 0 and with no quantity from a real file', async () => {
    const bundle = await readMoveInSpreadsheet(
      { kind: 'csv', text: CSV },
      { fileName: 'stock.csv', asOf: '2026-12-01T15:00:00.000Z' },
    );
    const cleaned = await cleanMoveInBundle(bundle);
    expect(cleaned.summary.zeroStockRows).toBe(2);
    expect(cleaned.summary.blankStockRows).toBe(1);
    expect(noStockRowsText(cleaned.summary)).toBe(
      '3 rows with no stock left out (2 with quantity 0, 1 with no quantity)',
    );
  });

  it('says it plainly for one kind of row, and nothing when there are none', () => {
    expect(noStockRowsText({ zeroStockRows: 1, blankStockRows: 0 })).toBe(
      '1 row with no stock left out (quantity 0)',
    );
    expect(noStockRowsText({ zeroStockRows: 0, blankStockRows: 4 })).toBe(
      '4 rows with no stock left out (no quantity)',
    );
    expect(noStockRowsText({ zeroStockRows: 0, blankStockRows: 0 })).toBeNull();
  });
});
