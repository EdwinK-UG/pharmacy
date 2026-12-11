import { describe, expect, it } from 'vitest';
import { cleanMoveInBundle } from './clean.js';
import { parseMoneyUgx, parseQuantity } from './money.js';
import { readMoveInSpreadsheet } from './spreadsheet.js';

/**
 * Review R5-M1 and R5-N2: a stock quantity that is not a bare number must never vanish. A number
 * with a unit word ("12 tabs") is read and flagged; anything else that is not blank ("1O",
 * "#VALUE!") is kept as a row that could not be read, so the owner types the quantity or leaves
 * the row out on purpose. Blank, zero and unreadable rows are counted separately.
 * Synthetic data only.
 */

const AS_OF = '2026-12-01T15:00:00.000Z';

describe('reading a stock quantity', () => {
  it('reads a number followed by a unit word, and says which word it was', () => {
    for (const [raw, qty, word] of [
      ['12 tabs', 12, 'tabs'],
      ['2 boxes', 2, 'boxes'],
      ['12 pcs', 12, 'pcs'],
      ['10 (tabs)', 10, 'tabs'],
      ['1,200 pcs', 1200, 'pcs'],
      ['3 btls', 3, 'btls'],
      ['5 Strips', 5, 'strips'],
    ] as const) {
      const q = parseQuantity(raw);
      expect(q.exact, raw).toBe(qty);
      expect(q.unitWord, raw).toBe(word);
      expect(q.unreadable, raw).toBe(false);
    }
    expect(parseQuantity('12').unitWord).toBeNull();
  });

  it('tells a blank cell from one that could not be read', () => {
    for (const raw of ['1O', '#VALUE!', 'twelve', '12 tablets of 500mg', '1.2.3']) {
      const q = parseQuantity(raw);
      expect(q.exact, raw).toBeNull();
      expect(q.unreadable, raw).toBe(true);
      expect(q.blank, raw).toBe(false);
    }
    for (const raw of ['', '   ', null, undefined]) {
      const q = parseQuantity(raw);
      expect(q.exact).toBeNull();
      expect(q.blank).toBe(true);
      expect(q.unreadable).toBe(false);
    }
  });

  it('reads "USh. 1000" and other currency labels with a dot (R5-N2)', () => {
    expect(parseMoneyUgx('USh. 1000').value).toBe(1000);
    expect(parseMoneyUgx('Shs. 2,500').value).toBe(2500);
    expect(parseMoneyUgx('UGX. 750/-').value).toBe(750);
    expect(parseMoneyUgx('1000 USh.').value).toBe(1000);
  });
});

describe('a generic spreadsheet with quantities that are not bare numbers', () => {
  const csv = [
    'Product name,Form / type,Sell price,Quantity,Expiry',
    'Zentamol,Tablet,1000,12 tabs,2027-06-30',
    'Bexacil,Capsule,2000,2 boxes,2027-06-30',
    'Aurexol,Tablet,500,1O,2027-06-30',
    'Kovarin,Syrup,3000,#VALUE!,2027-06-30',
    'Lumetra,Tablet,800,,2027-06-30',
    'Nivadol,Tablet,900,0,2027-06-30',
  ].join('\n');

  it('keeps every row with stock or an unreadable quantity, and counts blank and zero apart', async () => {
    const bundle = await readMoveInSpreadsheet(
      { kind: 'csv', text: csv },
      { fileName: 'units.csv', asOf: AS_OF },
    );
    const byName = (name: string) => {
      const p = bundle.products.find((x) => x.brandName === name);
      return bundle.lots.filter((l) => l.legacyProductKey === p?.legacyKey);
    };
    expect(byName('Zentamol').map((l) => [l.quantity, l.flags])).toEqual([
      [12, ['quantity_had_unit']],
    ]);
    expect(byName('Bexacil').map((l) => l.quantity)).toEqual([2]);
    for (const [name, raw] of [
      ['Aurexol', '1O'],
      ['Kovarin', '#VALUE!'],
    ] as const) {
      expect(byName(name).map((l) => [l.quantityUnreadable, l.quantityRaw])).toEqual([[true, raw]]);
    }
    expect(bundle.warnings.filter((w) => w.code === 'quantity_unreadable')).toEqual([
      expect.objectContaining({ row: 4, raw: '1O' }),
      expect.objectContaining({ row: 5, raw: '#VALUE!' }),
    ]);
    expect(bundle.zeroStockRowCount).toBe(1);
    expect(bundle.blankStockRowCount).toBe(1);

    const cleaned = await cleanMoveInBundle(bundle);
    expect(cleaned.summary.unreadableQuantityRows).toBe(2);
    expect(cleaned.summary.zeroStockRows).toBe(1);
    expect(cleaned.summary.blankStockRows).toBe(1);
    const unreadable = cleaned.lots.filter((l) => l.unreadableQuantity);
    expect(unreadable).toHaveLength(2);
    for (const l of unreadable) {
      // ticked, so the move-in waits until the owner types the quantity or leaves the row out
      expect(l.defaultSelected).toBe(true);
      expect(l.blockingIssues).toContain('unreadable_quantity');
    }
    expect(cleaned.summary.lotsNeedingAttention).toBe(2);
    const zentamol = cleaned.lots.find((l) => l.productName === 'Zentamol');
    expect(zentamol?.softNotes).toContain('quantity_had_unit');
    expect(zentamol?.blockingIssues).toEqual([]);
  });
});

describe('a Layout A Excel export with quantities that are not bare numbers', () => {
  const csv = [
    'Sno,Brand Name,Generic Name,Formulatiopn,Retail Price,Wholesale Price,Batch,Cost Price,Quantity Available,Quantity Stocked,Stock Date,Expiry Date',
    '2001,Zentamol 500,Paracetamol,Tablet,1000,800,ZT-1,500,12 pcs,20,2026-11-01,2027-06-30',
    '2002,Bexacil 250,Amoxicillin,Capsule,2000,1500,BX-1,900,1O,10,2026-11-01,2027-06-30',
    '2003,Lumetra,Lumetra,Tablet,800,600,LM-1,400,,5,2026-11-01,2027-06-30',
    '2004,Nivadol,Nivadol,Tablet,900,700,NV-1,400,0,5,2026-11-01,2027-06-30',
  ].join('\n');

  it('reads "12 pcs", keeps "1O" for the owner, and never unticks a product whose stock could not be read', async () => {
    const bundle = await readMoveInSpreadsheet(
      { kind: 'csv', text: csv },
      { fileName: 'layout-a.csv', asOf: AS_OF },
    );
    expect(bundle.source.kind).toBe('xlsx-layout-a');
    const lotOf = (sno: string) =>
      bundle.lots.find((l) => l.legacyProductKey === `layout-a|product|${sno}`);
    expect(lotOf('2001')?.quantity).toBe(12);
    expect(lotOf('2002')?.quantityUnreadable).toBe(true);
    expect(lotOf('2002')?.quantityRaw).toBe('1O');
    expect(bundle.warnings.map((w) => w.code)).toContain('quantity_unreadable');
    // a real zero and a blank are counted apart, and neither is the unreadable row
    expect(bundle.zeroStockRowCount).toBe(1);
    expect(bundle.blankStockRowCount).toBe(1);

    const cleaned = await cleanMoveInBundle(bundle);
    const bexacil = cleaned.products.find((p) => p.sno === '2002');
    expect(bexacil?.defaultSelected).toBe(true);
    expect(bexacil?.inactiveGroup).toBeNull();
    const lot = cleaned.lots.find((l) => l.productId === bexacil?.productId);
    expect(lot?.blockingIssues).toContain('unreadable_quantity');
    expect(lot?.costPerBaseUnitUgx).toBe(900);
    // the products with a real zero or no quantity at all are still left out as out of stock
    expect(cleaned.products.find((p) => p.sno === '2004')?.inactiveGroup).toBe('out_of_stock');
    expect(cleaned.products.find((p) => p.sno === '2003')?.inactiveGroup).toBe('out_of_stock');
  });
});

describe('Layout A SQL dump: stock quantities (PR #170 review)', () => {
  it('reads "12 pcs", keeps "1O" as a row to type, and tells zero and blank apart', async () => {
    const { readLayoutASqlDump } = await import('./layout-a-sql.js');
    const dump = `-- Generation Time: Dec 01, 2026 at 06:00 PM
CREATE TABLE \`medicine_list\` (\`sno\` int, \`trade_name\` varchar(50), \`generic_name\` varchar(50), \`type\` varchar(20), \`sell_price\` varchar(10), \`wsell\` int) DEFAULT CHARSET=latin1;
CREATE TABLE \`inventory\` (\`pid\` int, \`sno\` int, \`batch\` varchar(20), \`cost_price\` double, \`quantity\` varchar(10), \`expiry_date\` varchar(20)) DEFAULT CHARSET=latin1;
CREATE TABLE \`supplier\` (\`id\` int, \`name\` varchar(50)) DEFAULT CHARSET=latin1;
INSERT INTO \`medicine_list\` VALUES (1,'Zentamol 500mg','Paracetamol','Tablets','1000',800),(2,'Aurexol 250mg','Amoxicillin','Capsules','500',400);
INSERT INTO \`inventory\` VALUES (1,1,'ZM-1',50,'12 pcs','2027-06-30'),(2,2,'AX-1',100,'1O','2027-06-30'),(3,1,'ZM-2',50,NULL,'2027-06-30'),(4,2,'AX-2',100,'0','2027-06-30');
`;
    const bundle = await readLayoutASqlDump(new TextEncoder().encode(dump), {
      fileName: 'qty.sql',
    });
    expect(bundle.lots.map((l) => [l.batchNo, l.quantity, l.quantityUnreadable ?? false])).toEqual([
      ['ZM-1', 12, false],
      ['AX-1', 0, true],
    ]);
    expect(bundle.lots[0]?.flags).toContain('quantity_had_unit');
    expect(bundle.lots[1]?.quantityRaw).toBe('1O');
    expect(bundle.zeroStockRowCount).toBe(1);
    expect(bundle.blankStockRowCount).toBe(1);
    const w = bundle.warnings.find((x) => x.code === 'quantity_unreadable');
    expect(w?.row).toBe(2);
    expect(w?.raw).toBe('1O');

    const cleaned = await cleanMoveInBundle(bundle);
    expect(cleaned.summary.unreadableQuantityRows).toBe(1);
    const aurexol = cleaned.products.find((p) => p.brandName === 'Aurexol 250mg');
    expect(aurexol?.defaultSelected).toBe(true);
    const lot = cleaned.lots.find((l) => l.batchNo === 'AX-1');
    expect(lot?.unreadableQuantity).toBe(true);
    expect(lot?.quantityRaw).toBe('1O');
  });
});
