import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { moveInProductId } from './bundle.js';
import { cleanMoveInBundle, defaultCategoryMapping } from './clean.js';
import { readLayoutASqlDump, UNRECOGNISED_DUMP_MESSAGE } from './layout-a-sql.js';
import {
  generateMoveInTemplateXlsx,
  inspectMoveInSpreadsheet,
  readMoveInSpreadsheet,
} from './spreadsheet.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(__dirname, '../../test-fixtures/legacy');
const REPO_ROOT = resolve(__dirname, '../../../..');

describe('Layout A SQL dump adapter + cleaning', () => {
  it('parses the synthetic Layout A dump, skips sensitive tables, converts UTC+3 timestamps, enforces 12m boundary, and matches ReadableStream SHA-256', async () => {
    const sqlBytes = new Uint8Array(
      readFileSync(join(FIXTURES_DIR, 'synthetic-layout-a-small.sql')),
    );

    const bundleDefault = await readLayoutASqlDump(sqlBytes, {
      fileName: 'synthetic-layout-a-small.sql',
    });
    const bundleTinyChunks = await readLayoutASqlDump(sqlBytes, {
      fileName: 'synthetic-layout-a-small.sql',
      chunkSize: 17,
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let off = 0; off < sqlBytes.byteLength; off += 1024) {
          controller.enqueue(sqlBytes.subarray(off, Math.min(sqlBytes.byteLength, off + 1024)));
        }
        controller.close();
      },
    });
    const bundleStream = await readLayoutASqlDump(stream, {
      fileName: 'synthetic-layout-a-small.sql',
    });

    expect(bundleDefault.source.kind).toBe('sql-layout-a');
    // Dec 01, 2026 at 06:30 PM in Africa/Kampala (UTC+3) === 2026-12-01T15:30:00.000Z
    expect(bundleDefault.source.asOf).toBe('2026-12-01T15:30:00.000Z');
    expect(bundleDefault.products.length).toBe(200);
    expect(bundleDefault.suppliers.length).toBe(10);
    expect(bundleDefault.negativeStock.length).toBeGreaterThan(0);
    expect(bundleDefault.zeroStockRowCount).toBeGreaterThan(0);

    for (const lot of bundleDefault.lots) {
      expect(lot.quantity).toBeGreaterThan(0);
    }

    // Latin1 Windows-1252 decoding (é and ’) & SQL delimiters inside values
    const p1 = bundleDefault.products.find((p) => p.sno === '1001');
    const p2 = bundleDefault.products.find((p) => p.sno === '1002');
    const p3 = bundleDefault.products.find((p) => p.sno === '1003');
    const p4 = bundleDefault.products.find((p) => p.sno === '1004');
    expect(p1?.brandName).toBe("Zentamol 500mg Tabs 100's");
    expect(p1?.genericName).toBeNull();
    expect(p2?.brandName).toBe('Aurexil Créme 50g');
    expect(p3?.brandName).toBe('Nuvacort Children’s Syrup 100ml');
    expect(p4?.brandName).toBe('Karozen (A),(B); Special Tabs X30');

    const p6 = bundleDefault.products.find((p) => p.sno === '1006');
    expect(p6?.genericName).toBeNull();

    // Exact 12-month sales boundary (local 2025-12-01 18:30:00 EAT included, 18:29:59 EAT excluded)
    const p21 = bundleDefault.products.find((p) => p.sno === '1021');
    const p22 = bundleDefault.products.find((p) => p.sno === '1022');
    expect(p21?.qtySold12m).toBe(2);
    expect(p22?.qtySold12m).toBe(0);

    // Wholesale credit summary (last 12m only, excludes 2024 row)
    expect(bundleDefault.wholesaleCredit12m).toEqual([
      { customerName: 'Synthetic Clinic Alpha Ltd', totalCreditUgx: 575000, invoiceCount: 2 },
      { customerName: 'Synthetic Health Centre Beta', totalCreditUgx: 300000, invoiceCount: 1 },
    ]);

    // Chunk-size and ReadableStream SHA-256 invariance
    expect(bundleTinyChunks.products.length).toBe(bundleDefault.products.length);
    expect(bundleTinyChunks.lots.length).toBe(bundleDefault.lots.length);
    expect(bundleTinyChunks.source.fileSha256).toBe(bundleDefault.source.fileSha256);
    expect(bundleStream.source.fileSha256).toBe(bundleDefault.source.fileSha256);

    // Cleaning & summary consistency (review counts equal selected filters)
    const cleaned = await cleanMoveInBundle(bundleDefault);
    expect(cleaned.summary.mergedDuplicateGroups).toBeGreaterThanOrEqual(1);
    expect(cleaned.summary.unlinkedLots).toBeGreaterThanOrEqual(2);
    expect(cleaned.summary.selectedProducts).toBe(
      cleaned.products.filter((p) => p.defaultSelected).length,
    );
    expect(cleaned.summary.productsNeedingAttention).toBe(
      cleaned.products.filter((p) => p.defaultSelected && p.blockingIssues.length > 0).length,
    );
    expect(cleaned.summary.selectedLots).toBe(cleaned.lots.filter((l) => l.defaultSelected).length);
    expect(cleaned.summary.lotsNeedingAttention).toBe(
      cleaned.lots.filter((l) => l.defaultSelected && l.blockingIssues.length > 0).length,
    );
    // Unique productId invariant
    expect(new Set(cleaned.products.map((p) => p.productId)).size).toBe(cleaned.products.length);

    // Duplicate with same name + same price (sno 1010 & 1011) merged into 1
    const veltrox = cleaned.products.filter((p) => p.brandName === 'Veltrox 500mg Tabs X30');
    expect(veltrox).toHaveLength(1);
    expect(veltrox[0]?.mergedCount).toBe(2);
    expect(veltrox[0]?.softNotes).toContain('merged_duplicates');

    // Duplicate with same name + different price (sno 1012 & 1013) kept as 2 with Name (2)
    const soladerm = cleaned.products.filter((p) => p.brandName === 'Soladerm Cream 30g');
    expect(soladerm).toHaveLength(2);
    expect(soladerm.every((p) => p.blockingIssues.includes('same_name_different_price'))).toBe(
      true,
    );
    expect(soladerm.some((p) => p.suggestedName === 'Soladerm Cream 30g (2)')).toBe(true);

    // Duplicate Sno+Batch+Expiry lot merged with weighted-average rounded cost (25*316.6666 + 15*400 -> 40 qty @ 348)
    const p1Id = await moveInProductId('layout-a|product|1001');
    const p1Lot = cleaned.lots.find((l) => l.productId === p1Id && l.batchNo === 'ZM-01');
    expect(p1Lot?.quantity).toBe(40);
    expect(p1Lot?.costPerBaseUnitUgx).toBe(348);
  });

  it('handles footer-only mysqldump > 16 KB, missing timestamps (asOf=null + asOfHint), and mixed-case columns', async () => {
    const pad = `-- ${'z'.repeat(20_000)}\n`;
    const schema = `
CREATE TABLE \`medicine_list\` (\`Sno\` int, \`Trade_Name\` varchar(50), \`Generic_Name\` varchar(50), \`Type\` varchar(20), \`Sell_Price\` varchar(10), \`Wsell\` int, \`Bin\` varchar(10));
CREATE TABLE \`inventory\` (\`Pid\` int, \`Sno\` int, \`Batch\` varchar(20), \`Cost_Price\` double, \`Quantity\` int, \`Expiry_Date\` varchar(20));
CREATE TABLE \`supplier\` (\`Id\` int, \`Name\` varchar(50));
CREATE TABLE \`sales_list\` (\`Sno\` varchar(10), \`Quantity\` varchar(10), \`Datetime\` datetime);
INSERT INTO \`medicine_list\` VALUES (1,'Zenta Mixed','Paracetamol','Tablets','3000',2500,'A1');
INSERT INTO \`inventory\` VALUES (1,1,'B1',1500,10,'2027-06-30');
INSERT INTO \`sales_list\` VALUES ('1','2','2026-11-10 15:00:00');
`;

    // 1) Footer-only dump > 16 KB
    const footerDump = new TextEncoder().encode(
      `${pad}${schema}\n-- Dump completed on 2026-12-01 18:30:00\n`,
    );
    const footerBundle = await readLayoutASqlDump(footerDump, { fileName: 'footer.sql' });
    expect(footerBundle.source.asOf).toBe('2026-12-01T15:30:00.000Z');
    expect(footerBundle.products).toHaveLength(1);
    expect(footerBundle.products[0]?.brandName).toBe('Zenta Mixed');

    // 2) No timestamp at all -> asOf is null (NOT "now"), asOfHint comes from latest sale (15:00 EAT = 12:00Z)
    const noTsDump = new TextEncoder().encode(schema);
    const noTsBundle = await readLayoutASqlDump(noTsDump, { fileName: 'no-ts.sql' });
    expect(noTsBundle.source.asOf).toBeNull();
    expect(noTsBundle.source.asOfHint).toBe('2026-11-10T12:00:00.000Z');
  });

  it('rejects dumps that do not match Layout A table/column fingerprint', async () => {
    const unknown = new TextEncoder().encode(
      `CREATE TABLE \`other_app_items\` (\`id\` int, \`title\` varchar(50));\nINSERT INTO \`other_app_items\` VALUES (1, 'Foo');`,
    );
    await expect(readLayoutASqlDump(unknown, { fileName: 'other.sql' })).rejects.toThrow(
      UNRECOGNISED_DUMP_MESSAGE,
    );
  });
});

describe('Layout A Excel export adapter + cross-route ID stability', () => {
  it('auto-detects Layout A Excel, handles error/time/negative-serial/mm-yyyy cells, picks newest Stock Date price, and matches SQL product IDs', async () => {
    const xlsxBytes = new Uint8Array(
      readFileSync(join(FIXTURES_DIR, 'synthetic-layout-a-small.xlsx')),
    );
    const sqlBytes = new Uint8Array(
      readFileSync(join(FIXTURES_DIR, 'synthetic-layout-a-small.sql')),
    );

    const preview = inspectMoveInSpreadsheet({ kind: 'xlsx', data: xlsxBytes });
    expect(preview.isLayoutAExcel).toBe(true);

    const xlsxBundle = await readMoveInSpreadsheet(
      { kind: 'xlsx', data: xlsxBytes },
      { fileName: 'synthetic-layout-a-small.xlsx', asOf: '2026-12-01T15:30:00.000Z' },
    );
    const sqlBundle = await readLayoutASqlDump(sqlBytes, {
      fileName: 'synthetic-layout-a-small.sql',
    });

    expect(xlsxBundle.source.kind).toBe('xlsx-layout-a');
    expect(xlsxBundle.negativeStock.length).toBeGreaterThanOrEqual(1);
    expect(xlsxBundle.zeroStockRowCount).toBeGreaterThanOrEqual(1);

    // Sno 1001: newest Stock Date (02/12/26) has retail 3000 -> wins over 15/06/26 (2500)
    const p1001 = xlsxBundle.products.find((p) => p.sno === '1001');
    expect(p1001?.sellPriceUgx).toBe(3000);
    expect(p1001?.wholesalePriceUgx).toBe(2400);
    expect(p1001?.flags).toContain('price_differs_between_batches');
    expect(p1001?.genericName).toBeNull();

    // Month-only mm/yyyy Excel date cell (MON-ONLY-1, serial 46539 = 2027-06-01) -> 2027-06-30!
    const monOnlyLot = xlsxBundle.lots.find((l) => l.batchNo === 'MON-ONLY-1');
    expect(monOnlyLot?.expiryDate).toBe('2027-06-30');

    expect(xlsxBundle.lots.some((l) => l.flags.includes('qty_stocked_less_than_available'))).toBe(
      true,
    );

    expect(xlsxBundle.warnings.some((w) => w.code === 'expiry_excel_error')).toBe(true);
    expect(xlsxBundle.warnings.some((w) => w.code === 'expiry_time_only')).toBe(true);
    expect(xlsxBundle.warnings.some((w) => w.code === 'expiry_out_of_range')).toBe(true);

    // Cross-route deterministic ID check: importing Excel then SQL produces ZERO duplicate product IDs
    const xlsxCleaned = await cleanMoveInBundle(xlsxBundle);
    const sqlCleaned = await cleanMoveInBundle(sqlBundle);

    const xlsxBySno = new Map(xlsxCleaned.products.map((p) => [p.sno, p.productId]));
    const sqlBySno = new Map(sqlCleaned.products.map((p) => [p.sno, p.productId]));
    let sharedCount = 0;
    for (const [sno, xlsxId] of xlsxBySno) {
      const sqlId = sqlBySno.get(sno);
      if (sqlId) {
        sharedCount += 1;
        expect(xlsxId, `sno ${String(sno)}`).toBe(sqlId);
      }
    }
    expect(sharedCount).toBeGreaterThan(10);

    const outOfStock = xlsxCleaned.products.find((p) => p.sno === '1006');
    expect(outOfStock?.defaultSelected).toBe(false);
    expect(outOfStock?.inactiveGroup).toBe('out_of_stock');
  });
});

describe('Generic spreadsheet, template round-trip, duplicate prices, strength matching & unique IDs', () => {
  it('round-trips the generated Move-in template.xlsx cleanly', async () => {
    const templateBytes = generateMoveInTemplateXlsx();
    const preview = inspectMoveInSpreadsheet({ kind: 'xlsx', data: templateBytes });
    expect(preview.isLayoutAExcel).toBe(false);
    expect(preview.hasSuppliersSheet).toBe(true);
    expect(preview.inferredMapping.productName).toBe(0);
    expect(preview.inferredMapping.sellPrice).toBe(6);

    const bundle = await readMoveInSpreadsheet(
      { kind: 'xlsx', data: templateBytes },
      { fileName: 'Move-in template.xlsx', asOf: '2026-12-01T15:00:00.000Z' },
    );
    expect(bundle.products).toHaveLength(2);
    expect(bundle.lots).toHaveLength(2);
    expect(bundle.suppliers).toHaveLength(1);

    const cleaned = await cleanMoveInBundle(bundle);
    expect(cleaned.products.every((p) => p.blockingIssues.length === 0)).toBe(true);
    expect(cleaned.lots.every((l) => l.blockingIssues.length === 0)).toBe(true);
  });

  it('keeps price-divergent duplicate rows in generic spreadsheets and preserves barcodes when same-price rows merge', async () => {
    const csv = [
      'Product name,Form / type,Sell price,Barcode,Quantity,Expiry',
      'Zentacil,Capsule,100,,5,2027-06-30',
      'ZENTACIL,Capsule,200,,8,2027-07-31',
      'Aurexol,Tablet,500,,4,2027-06-30',
      'Aurexol,Tablet,500,6009998887776,6,2027-08-31',
    ].join('\n');

    const bundle = await readMoveInSpreadsheet(
      { kind: 'csv', text: csv },
      { fileName: 'dups.csv', asOf: '2026-12-01T15:00:00.000Z' },
    );
    const cleaned = await cleanMoveInBundle(bundle);

    // Different prices -> kept as 2 distinct products with same_name_different_price & Name (2)
    const zentacil = cleaned.products.filter((p) => p.brandName.toLowerCase() === 'zentacil');
    expect(zentacil).toHaveLength(2);
    expect(zentacil.every((p) => p.blockingIssues.includes('same_name_different_price'))).toBe(
      true,
    );
    expect(zentacil.some((p) => p.suggestedName?.endsWith('(2)'))).toBe(true);
    expect(new Set(zentacil.map((p) => p.productId)).size).toBe(2);

    // Same price -> merged, barcode from second row preserved!
    const aurexol = cleaned.products.find((p) => p.brandName === 'Aurexol');
    expect(aurexol?.barcode).toBe('6009998887776');
  });

  it('never matches a different strength and guarantees unique productIds when price variants collide with an existing product', async () => {
    const csv = [
      'Product name,Strength,Form / type,Sell price,Quantity,Expiry',
      'Paracetamol,500mg,Tablet,2000,10,2027-06-30',
      'Amoxil,,Capsule,100,5,2027-06-30',
      'Amoxil,,Capsule,200,7,2027-06-30',
      'Ibuprofen,,Tablet,1500,6,2027-06-30',
    ].join('\n');

    const bundle = await readMoveInSpreadsheet(
      { kind: 'csv', text: csv },
      { fileName: 'match.csv', asOf: '2026-12-01T15:00:00.000Z' },
    );
    const cleaned = await cleanMoveInBundle(bundle, {
      existing: {
        products: [
          { id: 'P250', brandName: 'Paracetamol', strength: '250mg' },
          { id: 'EX1', brandName: 'Amoxil', sellPriceUgx: 100 },
          { id: 'IBU1', brandName: 'Ibuprofen', strength: '200mg' },
          { id: 'IBU2', brandName: 'Ibuprofen', strength: '400mg' },
        ],
      },
    });

    // MUST #1: Paracetamol 500mg MUST NOT match existing Paracetamol 250mg
    const pcm = cleaned.products.find((p) => p.brandName === 'Paracetamol');
    expect(pcm?.existingProductId).toBeNull();
    expect(pcm?.productId).not.toBe('P250');

    // MUST #1: Ibuprofen (no strength) with 2 existing candidates -> NOT auto-matched, flagged ambiguous
    const ibu = cleaned.products.find((p) => p.brandName === 'Ibuprofen');
    expect(ibu?.existingProductId).toBeNull();
    expect(ibu?.blockingIssues).toContain('ambiguous_existing_match');

    // MUST #2: Amoxil @ 100 matches EX1; Amoxil @ 200 gets its own deterministic ID (NO duplicate productIds!)
    const amox = cleaned.products.filter((p) => p.brandName === 'Amoxil');
    expect(amox).toHaveLength(2);
    expect(new Set(cleaned.products.map((p) => p.productId)).size).toBe(cleaned.products.length);
    const amox100 = amox.find((p) => p.sellPriceUgx === 100);
    const amox200 = amox.find((p) => p.sellPriceUgx === 200);
    expect(amox100?.productId).toBe('EX1');
    expect(amox200?.productId).not.toBe('EX1');
    expect(amox200?.existingProductId).toBeNull();
  });

  it('flags barcode conflicts (with existing products and between peers) and blocks unresolved existing-product collisions with candidate hint', async () => {
    const csv = [
      'Product name,Form / type,Sell price,Barcode,Quantity,Expiry',
      'Alpha,Tablet,100,6001,5,2027-06-30',
      'Beta,Tablet,200,6001,5,2027-06-30',
      'Delta,Tablet,300,6002,5,2027-06-30',
      'Epsilon,Tablet,400,6002,5,2027-06-30',
      'Amoxil,Capsule,100,,5,2027-06-30',
      'Amoxil,Capsule,200,,7,2027-06-30',
    ].join('\n');

    const bundle = await readMoveInSpreadsheet(
      { kind: 'csv', text: csv },
      { fileName: 'conflicts.csv', asOf: '2026-12-01T15:00:00.000Z' },
    );
    const cleaned = await cleanMoveInBundle(bundle, {
      existing: {
        products: [
          { id: 'EX9', brandName: 'Gamma', barcodes: ['6001'] },
          { id: 'EX1', brandName: 'Amoxil' }, // no sellPriceUgx -> no unique winner!
        ],
      },
    });

    expect(new Set(cleaned.products.map((p) => p.productId)).size).toBe(cleaned.products.length);

    // SHOULD #1a: Alpha & Beta share barcode 6001 with existing EX9 -> both flagged barcode_conflict + ambiguous_existing_match
    for (const name of ['Alpha', 'Beta']) {
      const p = cleaned.products.find((x) => x.brandName === name);
      expect(p?.blockingIssues, name).toContain('barcode_conflict');
      expect(p?.blockingIssues, name).toContain('ambiguous_existing_match');
      expect(p?.existingProductId, name).toBe('EX9');
    }

    // SHOULD #1b: Delta & Epsilon share barcode 6002 with no existing product -> both flagged barcode_conflict
    for (const name of ['Delta', 'Epsilon']) {
      const p = cleaned.products.find((x) => x.brandName === name);
      expect(p?.blockingIssues, name).toContain('barcode_conflict');
    }

    // SHOULD #2: Amoxil @ 100 and @ 200 against existing EX1 (no price) -> BOTH get ambiguous_existing_match & keep EX1 hint
    const amox = cleaned.products.filter((p) => p.brandName === 'Amoxil');
    expect(amox).toHaveLength(2);
    for (const a of amox) {
      expect(a.alreadyInDawaTill).toBe(false);
      expect(a.existingProductId).toBe('EX1');
      expect(a.blockingIssues).toContain('ambiguous_existing_match');
    }
  });

  it('inherits blank sell prices from a product sole priced row in either order and keeps multi-price IDs order-independent', async () => {
    const csvPricedFirst = [
      'Product name,Form / type,Sell price,Quantity,Expiry,Batch number',
      'Zentamol,Tablet,1000,5,2027-06-30,A1',
      'Zentamol,Tablet,,7,2027-09-30,A2',
      'Bexatril,Tablet,200,4,2027-06-30,B1',
      'Bexatril,Tablet,100,4,2027-09-30,B2',
    ].join('\n');

    const csvBlankFirst = [
      'Product name,Form / type,Sell price,Quantity,Expiry,Batch number',
      'Zentamol,Tablet,,7,2027-09-30,A2',
      'Zentamol,Tablet,1000,5,2027-06-30,A1',
      'Bexatril,Tablet,100,4,2027-09-30,B2',
      'Bexatril,Tablet,200,4,2027-06-30,B1',
    ].join('\n');

    const c1 = await cleanMoveInBundle(
      await readMoveInSpreadsheet(
        { kind: 'csv', text: csvPricedFirst },
        { fileName: 'order1.csv', asOf: '2026-12-01T15:00:00.000Z' },
      ),
    );
    const c2 = await cleanMoveInBundle(
      await readMoveInSpreadsheet(
        { kind: 'csv', text: csvBlankFirst },
        { fileName: 'order2.csv', asOf: '2026-12-01T15:00:00.000Z' },
      ),
    );

    // SHOULD #3: Both orders produce ONE clean Zentamol product at 1000 UGX with 2 lots and 0 blocking issues
    for (const c of [c1, c2]) {
      const z = c.products.filter((p) => p.brandName === 'Zentamol');
      expect(z).toHaveLength(1);
      expect(z[0]?.sellPriceUgx).toBe(1000);
      expect(z[0]?.blockingIssues).toEqual([]);
      expect(z[0]?.lotCount).toBe(2);
      expect(z[0]?.totalStockQty).toBe(12);
    }

    // NIT #7: Bexatril 100 and Bexatril 200 get identical productIds regardless of row order
    const idOf = (c: typeof c1, price: number) =>
      c.products.find((p) => p.brandName === 'Bexatril' && p.sellPriceUgx === price)?.productId;
    expect(idOf(c1, 100)).toBe(idOf(c2, 100));
    expect(idOf(c1, 200)).toBe(idOf(c2, 200));
  });

  it('flags fractional quantities (0.5 and 0.4) as blocking instead of rounding up or silently dropping', async () => {
    const csv = [
      'Product name,Form / type,Sell price,Quantity,Expiry',
      'Zenta Half,Tablet,2000,0.5,2027-06-30',
      'Zenta Small,Tablet,2000,0.4,2027-06-30',
    ].join('\n');

    const bundle = await readMoveInSpreadsheet(
      { kind: 'csv', text: csv },
      { fileName: 'frac.csv', asOf: '2026-12-01T15:00:00.000Z' },
    );
    expect(bundle.lots).toHaveLength(2);
    expect(bundle.zeroStockRowCount).toBe(0);

    const cleaned = await cleanMoveInBundle(bundle);
    expect(cleaned.lots).toHaveLength(2);
    expect(cleaned.lots.every((l) => l.fractionalQuantity)).toBe(true);
    expect(cleaned.lots.every((l) => l.blockingIssues.includes('fractional_quantity'))).toBe(true);
    expect(cleaned.summary.lotsNeedingAttention).toBe(2);
  });

  it('infers column mapping from synonyms in CSV and parses Uganda dd/mm/yyyy dates', async () => {
    const csv = [
      'Item,Selling Price,QOH,EXP DATE,Lot,Bin',
      'Zentamol 500mg,"12,500/=",20,03/04/2027,B-1,A2',
    ].join('\n');

    const bundle = await readMoveInSpreadsheet(
      { kind: 'csv', text: csv },
      { fileName: 'export.csv' },
    );
    expect(bundle.source.asOf).toBeNull();
    expect(bundle.products[0]?.sellPriceUgx).toBe(12500);
    expect(bundle.lots[0]?.expiryDate).toBe('2027-04-03');
    expect(bundle.lots[0]?.quantity).toBe(20);
    expect(bundle.lots[0]?.shelf).toBe('A2');
  });

  it('maps all Layout A categories including typos and flags unknown categories for owner choice', () => {
    expect(defaultCategoryMapping('Tablets ')).toEqual({
      kind: 'medicine',
      dosageForm: 'tablet',
      needsChoice: false,
    });
    expect(defaultCategoryMapping('Injectablesable')).toEqual({
      kind: 'medicine',
      dosageForm: 'injection',
      needsChoice: false,
    });
    expect(defaultCategoryMapping('Medical Suppllies')).toEqual({
      kind: 'medical_device_consumable',
      dosageForm: null,
      needsChoice: false,
    });
    expect(defaultCategoryMapping('Sundries Items')).toEqual({
      kind: 'medical_device_consumable',
      dosageForm: null,
      needsChoice: false,
    });
    expect(defaultCategoryMapping('Cosmetics')).toEqual({
      kind: 'cosmetic_personal_care',
      dosageForm: null,
      needsChoice: false,
    });
    for (const unk of ['Others', 'Generals', 'Specials', '']) {
      expect(defaultCategoryMapping(unk).needsChoice, unk).toBe(true);
    }
  });

  it('matches existing DawaTill products by barcode first and skips lots when product already has stock', async () => {
    const csv = [
      'Product name,Form / type,Sell price,Barcode,Quantity,Expiry',
      'Zentamol Tabs,Tablet,3000,6001234567890,15,2027-12-31',
      'Aurexil Caps,Capsule,5000,,10,',
    ].join('\n');

    const bundle = await readMoveInSpreadsheet(
      { kind: 'csv', text: csv },
      { fileName: 'stock.csv', asOf: '2026-12-01T15:00:00.000Z' },
    );
    const cleaned = await cleanMoveInBundle(bundle, {
      existing: {
        products: [
          {
            id: 'prod-existing-1',
            brandName: 'Different Name',
            barcodes: ['6001234567890'],
            stockOnHandBase: 50,
          },
        ],
      },
    });

    const p1 = cleaned.products[0];
    expect(p1?.alreadyInDawaTill).toBe(true);
    expect(p1?.existingProductId).toBe('prod-existing-1');
    expect(p1?.matchedBy).toBe('barcode');

    const l1 = cleaned.lots.find((l) => l.productId === 'prod-existing-1');
    expect(l1?.alreadyHasStock).toBe(true);
    expect(l1?.defaultSelected).toBe(false);

    const l2 = cleaned.lots.find((l) => l.productName === 'Aurexil Caps');
    expect(l2?.blockingIssues).toContain('no_expiry_medicine');
  });
});

describe('Privacy guard: tracked .sql/.xlsx/.xls/.csv files match exact allowlist', () => {
  it('allows only explicitly allowlisted synthetic fixtures, NDA reference files, and D1 migrations', () => {
    const allowed = new Set([
      'apps/site/migrations/0001_activation_requests.sql',
      'data/reference/nda/nda-register-herbal-human-2026-11.csv',
      'data/reference/nda/nda-register-human-2024-02.xlsx',
      'data/reference/nda/nda-register-human-2026-11.xlsx',
      'data/reference/nda/nda-register-local-traditional-herbal-2026-11.csv',
      'fixtures/synthetic-invoices/catalogue.csv',
      'packages/ingest/test-fixtures/legacy/synthetic-layout-a-small.sql',
      'packages/ingest/test-fixtures/legacy/synthetic-layout-a-small.xlsx',
    ]);

    const output = execFileSync(
      'git',
      ['ls-files', '*.sql', '*.sql.gz', '*.xlsx', '*.xls', '*.csv'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const tracked = output
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    const unexpected = tracked.filter((p) => !allowed.has(p));
    expect(unexpected).toEqual([]);
  });
});
