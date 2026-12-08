import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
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
  it('parses the synthetic Layout A dump, skips sensitive tables, enforces 12m sales boundary, and produces stable IDs across chunk sizes', async () => {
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

    expect(bundleDefault.source.kind).toBe('sql-layout-a');
    expect(bundleDefault.source.asOf).toBe('2026-12-01T18:30:00.000Z');
    expect(bundleDefault.products.length).toBe(200);
    expect(bundleDefault.suppliers.length).toBe(10);
    expect(bundleDefault.negativeStock.length).toBeGreaterThan(0);
    expect(bundleDefault.zeroStockRowCount).toBeGreaterThan(0);

    // Every emitted lot has strictly positive quantity
    for (const lot of bundleDefault.lots) {
      expect(lot.quantity).toBeGreaterThan(0);
    }

    // Latin1 Windows-1252 decoding (é and ’) & SQL delimiters inside values
    const p1 = bundleDefault.products.find((p) => p.sno === '1001');
    const p2 = bundleDefault.products.find((p) => p.sno === '1002');
    const p3 = bundleDefault.products.find((p) => p.sno === '1003');
    const p4 = bundleDefault.products.find((p) => p.sno === '1004');
    expect(p1?.brandName).toBe("Zentamol 500mg Tabs 100's");
    expect(p1?.genericName).toBeNull(); // differs from brand only by apostrophe -> no generic
    expect(p2?.brandName).toBe('Aurexil Créme 50g');
    expect(p3?.brandName).toBe('Nuvacort Children’s Syrup 100ml');
    expect(p4?.brandName).toBe('Karozen (A),(B); Special Tabs X30');

    // Garbled generic within edit distance 2 -> treated as no generic
    const p6 = bundleDefault.products.find((p) => p.sno === '1006');
    expect(p6?.genericName).toBeNull();

    // Exact 12-month sales boundary (2025-12-01 18:30:00 included, 18:29:59 excluded)
    const p21 = bundleDefault.products.find((p) => p.sno === '1021');
    const p22 = bundleDefault.products.find((p) => p.sno === '1022');
    expect(p21?.qtySold12m).toBe(2);
    expect(p22?.qtySold12m).toBe(0);

    // Wholesale credit summary (last 12m only, excludes 2024 row)
    expect(bundleDefault.wholesaleCredit12m).toEqual([
      { customerName: 'Synthetic Clinic Alpha Ltd', totalCreditUgx: 575000, invoiceCount: 2 },
      { customerName: 'Synthetic Health Centre Beta', totalCreditUgx: 300000, invoiceCount: 1 },
    ]);

    // Chunk-size invariance
    expect(bundleTinyChunks.products.length).toBe(bundleDefault.products.length);
    expect(bundleTinyChunks.lots.length).toBe(bundleDefault.lots.length);
    expect(bundleTinyChunks.source.fileSha256).toBe(bundleDefault.source.fileSha256);

    // Cleaning & deduplication
    const cleaned = await cleanMoveInBundle(bundleDefault);
    expect(cleaned.summary.mergedDuplicateGroups).toBeGreaterThanOrEqual(1);
    expect(cleaned.summary.unlinkedLots).toBeGreaterThanOrEqual(2); // sno=0 & sno=999999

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
  it('auto-detects Layout A Excel, handles error/time/negative-serial cells, picks newest Stock Date price, and matches SQL product IDs', async () => {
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
      { fileName: 'synthetic-layout-a-small.xlsx', asOf: '2026-12-01T18:30:00.000Z' },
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
    expect(p1001?.genericName).toBeNull(); // differs only by apostrophe

    // Quantity Stocked < Quantity Available soft flag present
    expect(xlsxBundle.lots.some((l) => l.flags.includes('qty_stocked_less_than_available'))).toBe(
      true,
    );

    // #VALUE!, time-only, and negative serial -693626 did not crash and became null expiry + warning
    expect(xlsxBundle.warnings.some((w) => w.code === 'expiry_excel_error')).toBe(true);
    expect(xlsxBundle.warnings.some((w) => w.code === 'expiry_time_only')).toBe(true);
    expect(xlsxBundle.warnings.some((w) => w.code === 'expiry_out_of_range')).toBe(true);

    // Cross-route deterministic ID check: importing Excel then SQL produces ZERO duplicate product IDs!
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

    // Out-of-stock product (sno 1006, qty=0) is unticked by default in Layout A Excel
    const outOfStock = xlsxCleaned.products.find((p) => p.sno === '1006');
    expect(outOfStock?.defaultSelected).toBe(false);
    expect(outOfStock?.inactiveGroup).toBe('out_of_stock');
  });
});

describe('Generic spreadsheet, template round-trip, category mapping & existing matching', () => {
  it('round-trips the generated Move-in template.xlsx cleanly', async () => {
    const templateBytes = generateMoveInTemplateXlsx();
    const preview = inspectMoveInSpreadsheet({ kind: 'xlsx', data: templateBytes });
    expect(preview.isLayoutAExcel).toBe(false);
    expect(preview.hasSuppliersSheet).toBe(true);
    expect(preview.inferredMapping.productName).toBe(0);
    expect(preview.inferredMapping.sellPrice).toBe(6);

    const bundle = await readMoveInSpreadsheet(
      { kind: 'xlsx', data: templateBytes },
      { fileName: 'Move-in template.xlsx', asOf: '2026-12-01T18:00:00.000Z' },
    );
    expect(bundle.products).toHaveLength(2);
    expect(bundle.lots).toHaveLength(2);
    expect(bundle.suppliers).toHaveLength(1);

    const cleaned = await cleanMoveInBundle(bundle);
    // Medicine has expiry -> no blocking issues; non-medicine has no expiry -> also no blocking issues!
    expect(cleaned.products.every((p) => p.blockingIssues.length === 0)).toBe(true);
    expect(cleaned.lots.every((l) => l.blockingIssues.length === 0)).toBe(true);
  });

  it('infers column mapping from synonyms in CSV and parses Uganda dd/mm/yyyy dates', async () => {
    const csv = [
      'Item,Selling Price,QOH,EXP DATE,Lot,Bin',
      'Zentamol 500mg,"12,500/=",20,03/04/2027,B-1,A2',
    ].join('\n');

    const bundle = await readMoveInSpreadsheet(
      { kind: 'csv', text: csv },
      { fileName: 'export.csv', asOf: '2026-12-01T18:00:00.000Z' },
    );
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

  it('matches existing DawaTill products by barcode first, then name, and skips lots when product already has stock', async () => {
    const csv = [
      'Product name,Form / type,Sell price,Barcode,Quantity,Expiry',
      'Zentamol Tabs,Tablet,3000,6001234567890,15,2027-12-31',
      'Aurexil Caps,Capsule,5000,,10,',
    ].join('\n');

    const bundle = await readMoveInSpreadsheet(
      { kind: 'csv', text: csv },
      { fileName: 'stock.csv', asOf: '2026-12-01T18:00:00.000Z' },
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

    // Medicine without expiry blocks
    const l2 = cleaned.lots.find((l) => l.productName === 'Aurexil Caps');
    expect(l2?.blockingIssues).toContain('no_expiry_medicine');
  });
});

describe('Privacy guard: no unexpected .sql files committed in the repository', () => {
  it('allows .sql files only in synthetic legacy fixtures and Cloudflare D1 migrations', () => {
    const allowedPrefixes = ['packages/ingest/test-fixtures/legacy/', 'apps/site/migrations/'];
    const skipDirs = new Set([
      '.git',
      'node_modules',
      'dist',
      'dist-eval',
      'build',
      'target',
      '.wrangler',
      '.wrangler-e2e',
      'tmp',
    ]);

    const foundSql: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (skipDirs.has(entry.name)) continue;
          walk(join(dir, entry.name));
        } else if (entry.name.endsWith('.sql') || entry.name.endsWith('.sql.gz')) {
          const rel = relative(REPO_ROOT, join(dir, entry.name)).replace(/\\/g, '/');
          foundSql.push(rel);
        }
      }
    };
    walk(REPO_ROOT);

    const unexpected = foundSql.filter(
      (p) => !allowedPrefixes.some((prefix) => p.startsWith(prefix)),
    );
    expect(unexpected).toEqual([]);
  });
});
