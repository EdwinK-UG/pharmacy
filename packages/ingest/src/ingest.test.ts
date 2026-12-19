import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import {
  buildConsentedCaptureBundle,
  extractInvoiceFromTableRows,
  inferColumnMapping,
  matchInvoiceLine,
  batchNoKey,
  batchNosEqual,
  normalizeBatchNo,
  normalizeDescriptionKey,
  normalizeExpiry,
  normalizePack,
  normalizeStrength,
  normalizeUgx,
  parseCsvText,
  parseXlsxBuffer,
  reconstructInvoiceFromPositionedTokens,
  suggestSellingPriceUgx,
  validateDraftGrn,
  type MatchableProduct,
  type PositionedTextToken,
} from './index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(
  __dirname,
  '../../../data/fixtures/synthetic-kampala-wholesale-01.json',
);

interface GoldenFixture {
  csv: string;
  positionedTokens: PositionedTextToken[];
  groundTruth: {
    supplierName: string;
    invoiceNo: string;
    invoiceDate: string;
    totalUgx: number;
    lines: Array<{
      description: string;
      packBaseQty: number;
      batchNo: string;
      expiryDate: string;
      invoicedQty: number;
      unitCostUgx: number;
      lineTotalUgx: number;
    }>;
  };
}

describe('@dawa/ingest M06 Normalisers, Extraction, Matching, Validation & Golden-File Regression', () => {
  it('normalises Ugandan expiry, pack, strength, UGX money, and batch formats', () => {
    // Expiry formats (month-end when day omitted, incl. leap years)
    expect(normalizeExpiry('03/28')).toBe('2028-03-31');
    expect(normalizeExpiry('02/28')).toBe('2028-02-29'); // 2028 leap year
    expect(normalizeExpiry('02/27')).toBe('2027-02-28'); // 2027 non-leap
    expect(normalizeExpiry('03/2028')).toBe('2028-03-31');
    expect(normalizeExpiry('MAR-28')).toBe('2028-03-31');
    expect(normalizeExpiry('2028-03')).toBe('2028-03-31');
    expect(normalizeExpiry('EXP 03.2028')).toBe('2028-03-31');
    expect(normalizeExpiry('15/11/2026')).toBe('2026-11-15');
    expect(normalizeExpiry('invalid')).toBeNull();

    // Pack formats
    expect(normalizePack('10x10')).toMatchObject({ baseQty: 100, unitHint: 'box' });
    expect(normalizePack("100's")).toMatchObject({ baseQty: 100, unitHint: 'box' });
    expect(normalizePack('1x100')).toMatchObject({ baseQty: 100, unitHint: 'pack' });
    expect(normalizePack('30ML')).toMatchObject({ baseQty: 1, unitHint: 'bottle' });
    expect(normalizePack('Bottle 100ml')).toMatchObject({ baseQty: 1, unitHint: 'bottle' });
    expect(normalizePack('BOX/100')).toMatchObject({ baseQty: 100, unitHint: 'box' });
    expect(normalizePack('STRIP 10')).toMatchObject({ baseQty: 10, unitHint: 'strip' });

    // Strength formats
    expect(normalizeStrength('500mg')).toBe('500mg');
    expect(normalizeStrength('500 MG')).toBe('500mg');
    expect(normalizeStrength('0.5g')).toBe('500mg');
    expect(normalizeStrength('250mg/5ml')).toBe('250mg/5ml');
    expect(normalizeStrength('80/480')).toBe('80/480');
    expect(normalizeStrength('Coartem 20/120mg')).toBe('20/120');
    expect(normalizeStrength('20mg/120mg')).toBe('20/120');
    expect(normalizeStrength('Vitamin B12 1000mcg')).toBe('1000mcg');

    // Money formats (integer UGX)
    expect(normalizeUgx('18,500')).toBe(18500);
    expect(normalizeUgx('UGX 18,500')).toBe(18500);
    expect(normalizeUgx('108,000/=')).toBe(108000);
    expect(normalizeUgx('Shs 4,500.00')).toBe(4500);
    expect(normalizeUgx('not-money')).toBeNull();

    // Batch numbers
    expect(normalizeBatchNo('B.No AMX2604')).toBe('AMX2604');
    expect(normalizeBatchNo('Lot PCM9912')).toBe('PCM9912');
    expect(normalizeBatchNo('BN: CPR3310')).toBe('CPR3310');
    expect(normalizeBatchNo('Batch # OMP7784')).toBe('OMP7784');
  });

  it('keeps a real leading BN/LOT/BATCH and strips only unambiguous labels', () => {
    expect(normalizeBatchNo('BN2301')).toBe('BN2301');
    expect(normalizeBatchNo('bn2301')).toBe('BN2301');
    expect(normalizeBatchNo('LOT42')).toBe('LOT42');
    expect(normalizeBatchNo('BATCH7')).toBe('BATCH7');
    expect(normalizeBatchNo('BNO123')).toBe('BNO123');
    expect(normalizeBatchNo('BN: 2301')).toBe('2301');
    expect(normalizeBatchNo('BN 2301')).toBe('2301');
    expect(normalizeBatchNo('BN-2301')).toBe('2301');
    expect(normalizeBatchNo('Batch No. 2301')).toBe('2301');
    expect(normalizeBatchNo('Batch No 2301')).toBe('2301');
    expect(normalizeBatchNo('BATCH NO: 2301')).toBe('2301');
    expect(normalizeBatchNo('Lot No. AB1')).toBe('AB1');
    expect(normalizeBatchNo('B.No 2301')).toBe('2301');
    expect(normalizeBatchNo('B.NO. 2301')).toBe('2301');
    expect(normalizeBatchNo('B/N 2301')).toBe('2301');
    expect(normalizeBatchNo(' amx 26 04 ')).toBe('AMX2604');
    // A label with nothing after it is not stripped to an empty batch.
    expect(normalizeBatchNo('BN:')).toBe('BN:');
  });

  it('compares batch numbers case-, space- and dash-insensitively on both sides', () => {
    expect(batchNoKey('AB-12')).toBe('AB12');
    expect(batchNoKey(null)).toBe('');
    expect(batchNosEqual('BN2301', 'bn2301')).toBe(true);
    expect(batchNosEqual('BN2301', 'BN: 2301')).toBe(false); // "BN:" is a label, 2301 is the batch
    expect(batchNosEqual('Batch No. 2301', '2301')).toBe(true);
    expect(batchNosEqual('AB-12', 'ab 12')).toBe(true);
    expect(batchNosEqual('BN2301', '2301')).toBe(false);
    expect(batchNosEqual('A1', 'A2')).toBe(false);
    expect(batchNosEqual('', '')).toBe(false);
    expect(batchNosEqual(null, 'A1')).toBe(false);
  });

  it('passes golden-file regression for CSV, XLSX, and positioned-token (T0 PDF / T1 OCR) extraction', () => {
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as GoldenFixture;

    // 1. CSV extraction
    const csvRows = parseCsvText(fixture.csv);
    const colMap = inferColumnMapping(csvRows[0] ?? []);
    const csvDraft = extractInvoiceFromTableRows(csvRows, colMap, {
      sourceTier: 'T0_CSV',
      supplierName: fixture.groundTruth.supplierName,
      invoiceNo: fixture.groundTruth.invoiceNo,
      invoiceDate: fixture.groundTruth.invoiceDate,
    });
    expect(csvDraft.lines).toHaveLength(fixture.groundTruth.lines.length);
    expect(csvDraft.totalUgx).toBe(fixture.groundTruth.totalUgx);
    for (let i = 0; i < fixture.groundTruth.lines.length; i++) {
      const expected = fixture.groundTruth.lines[i];
      const actual = csvDraft.lines[i];
      expect(actual).toMatchObject(expected ?? {});
    }

    // 2. XLSX round-trip extraction
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet(csvRows);
    XLSX.utils.book_append_sheet(wb, ws, 'Invoice');
    const xlsxBytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    const xlsxRows = parseXlsxBuffer(xlsxBytes);
    const xlsxDraft = extractInvoiceFromTableRows(xlsxRows, inferColumnMapping(xlsxRows[0] ?? []), {
      sourceTier: 'T0_XLSX',
    });
    expect(xlsxDraft.lines).toHaveLength(5);
    expect(xlsxDraft.totalUgx).toBe(609000);

    // 3. Positioned-token (T0 PDF / T1 OCR) table reconstruction
    const ocrDraft = reconstructInvoiceFromPositionedTokens(fixture.positionedTokens, 'T1_OCR');
    expect(ocrDraft.supplierName).toBe(fixture.groundTruth.supplierName);
    expect(ocrDraft.invoiceNo).toBe(fixture.groundTruth.invoiceNo);
    expect(ocrDraft.invoiceDate).toBe(fixture.groundTruth.invoiceDate);
    expect(ocrDraft.totalUgx).toBe(fixture.groundTruth.totalUgx);
    expect(ocrDraft.lines).toHaveLength(fixture.groundTruth.lines.length);
    for (let i = 0; i < fixture.groundTruth.lines.length; i++) {
      const expected = fixture.groundTruth.lines[i];
      const actual = ocrDraft.lines[i];
      expect(actual).toMatchObject(expected ?? {});
    }

    // Low-confidence OCR cells (< 0.85) are flagged in confidences
    const lowConf = ocrDraft.confidences.filter((c) => c.confidence < 0.85);
    expect(lowConf.some((c) => c.lineIndex === 2 && c.field === 'description')).toBe(true);
    expect(lowConf.some((c) => c.lineIndex === 4 && c.field === 'batchNo')).toBe(true);
  });

  it('matches products by learned alias -> GTIN -> fuzzy (enforcing exact strength & form compatibility)', () => {
    const catalogue: MatchableProduct[] = [
      {
        id: 'prod-amox-500',
        brandName: 'Amoxyl 500mg',
        genericName: 'Amoxicillin',
        strength: '500mg',
        dosageForm: 'capsule',
        barcodes: ['6161100123456'],
        units: [
          { level: 'strip', baseQty: 10, name: 'Strip' },
          { level: 'box', baseQty: 100, name: 'Box (10x10)' },
        ],
      },
      {
        id: 'prod-amox-250',
        brandName: 'Amoxyl 250mg',
        genericName: 'Amoxicillin',
        strength: '250mg',
        dosageForm: 'capsule',
        barcodes: [],
        units: [{ level: 'box', baseQty: 100, name: 'Box' }],
      },
      {
        id: 'prod-amox-syr',
        brandName: 'Amoxyl 250mg/5ml Syrup',
        genericName: 'Amoxicillin',
        strength: '250mg/5ml',
        dosageForm: 'syrup',
        barcodes: [],
        units: [{ level: 'bottle', baseQty: 1, name: 'Bottle' }],
      },
    ];

    // 1. Learned supplier alias takes top priority
    const aliasHit = matchInvoiceLine({
      supplierId: 'sup-kpd',
      supplierCode: 'KPD-001',
      description: 'AMOXICILLIN 500MG CAPS',
      packBaseQty: 100,
      catalogue,
      aliases: [
        {
          supplierId: 'sup-kpd',
          supplierCode: 'KPD-001',
          normalizedDescription: normalizeDescriptionKey('AMOXICILLIN 500MG CAPS'),
          productId: 'prod-amox-500',
          unitLevel: 'box',
        },
      ],
    });
    expect(aliasHit.bestMatch?.source).toBe('alias');
    expect(aliasHit.bestMatch?.productId).toBe('prod-amox-500');

    // 2. GTIN match works with 14-digit leading zero -> EAN-13
    const gtinHit = matchInvoiceLine({
      supplierId: 'sup-kpd',
      gtin: '06161100123456',
      description: 'UNRECOGNIZED NAME',
      packBaseQty: 100,
      catalogue,
      aliases: [],
    });
    expect(gtinHit.bestMatch?.source).toBe('gtin');
    expect(gtinHit.bestMatch?.productId).toBe('prod-amox-500');

    // 3. Fuzzy match enforces exact strength (0.5g === 500mg, rejects 250mg)
    const fuzzyHit = matchInvoiceLine({
      supplierId: 'sup-kpd',
      description: 'AMOXICILLIN 0.5G CAPSULES',
      packBaseQty: 100,
      catalogue,
      aliases: [],
    });
    expect(fuzzyHit.bestMatch?.source).toBe('fuzzy');
    expect(fuzzyHit.bestMatch?.productId).toBe('prod-amox-500');
    expect(fuzzyHit.candidates.some((c) => c.productId === 'prod-amox-250')).toBe(false);

    // 4. Brand-only invoice line matches even when genericName has multiple tokens
    const coartemHit = matchInvoiceLine({
      supplierId: 'sup-kpd',
      description: 'Coartem 20/120mg Tabs',
      packBaseQty: 24,
      catalogue: [
        ...catalogue,
        {
          id: 'prod-coartem',
          brandName: 'Coartem',
          genericName: 'Artemether + Lumefantrine',
          strength: '20mg/120mg',
          dosageForm: 'tablet',
          barcodes: [],
          units: [{ level: 'pack', baseQty: 24, name: 'Pack' }],
        },
      ],
      aliases: [],
    });
    expect(coartemHit.bestMatch?.productId).toBe('prod-coartem');
    expect(coartemHit.bestMatch?.score).toBeGreaterThanOrEqual(0.85);
  });

  it('validates arithmetic, duplicate invoices, expired/short-dated stock, ±10% price changes, and markup suggestions', () => {
    const result = validateDraftGrn({
      supplierId: 'sup-1',
      asOfDateIso: '2026-11-27',
      existingSupplierInvoiceNos: ['INV-2026-0001'],
      lastCostPerBaseUnitByProductId: new Map([['prod-1', 150]]),
      draft: {
        sourceTier: 'MANUAL',
        supplierName: 'Kampala Pharma',
        invoiceNo: 'INV-2026-0001',
        invoiceDate: '2026-11-27',
        subtotalUgx: 30000,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: 35000, // total mismatch
        lines: [
          {
            lineIndex: 0,
            description: 'Amoxicillin 500mg',
            packText: '10x10',
            packBaseQty: 100,
            batchNo: 'B1',
            expiryDate: '2026-10-31', // expired -> error
            invoicedQty: 1,
            receivedQty: 1,
            freeQty: 0,
            unitCostUgx: 20000, // 200/base vs 150 prev = +33% -> price alert
            lineTotalUgx: 25000, // line arithmetic mismatch
            matchedProductId: 'prod-1',
            matchedUnitLevel: 'box',
            verified: true,
          },
          {
            lineIndex: 1,
            description: 'Paracetamol 500mg',
            packText: '10x10',
            packBaseQty: 100,
            batchNo: 'B2',
            expiryDate: '2027-02-28', // < 6 months -> short expiry warning
            invoicedQty: 1,
            receivedQty: 1,
            freeQty: 0,
            unitCostUgx: 5000,
            lineTotalUgx: 5000,
            matchedProductId: 'prod-2',
            matchedUnitLevel: 'box',
            verified: true,
          },
        ],
      },
    });

    expect(result.canPost).toBe(false);
    expect(result.errors.map((e) => e.code)).toContain('DUPLICATE_INVOICE');
    expect(result.errors.map((e) => e.code)).toContain('EXPIRED_STOCK');
    // 20,000 against 25,000 is 20 % off: a misread number, so it holds the posting (review R5-M2)
    expect(result.errors.map((e) => e.code)).toContain('ARITHMETIC_LINE_MISMATCH');
    expect(result.warnings.map((w) => w.code)).toContain('ARITHMETIC_TOTAL_MISMATCH');
    expect(result.warnings.map((w) => w.code)).toContain('SHORT_EXPIRY');
    expect(result.warnings.map((w) => w.code)).toContain('PRICE_CHANGE_ALERT');

    // Integer UGX markup suggestion
    expect(suggestSellingPriceUgx(18500, 25, 100)).toBe(23100);
    expect(suggestSellingPriceUgx(4500, 30, 100)).toBe(5900);
  });

  it('requires explicit opt-in consent before building a Data Capture Kit bundle', async () => {
    const draft = {
      sourceTier: 'T1_OCR' as const,
      supplierName: 'Kampala Pharma',
      invoiceNo: 'INV-99',
      invoiceDate: '2026-11-27',
      subtotalUgx: 18500,
      discountUgx: 0,
      taxUgx: 0,
      totalUgx: 18500,
      lines: [],
    };
    const bytes = new Uint8Array([137, 80, 78, 71]);

    await expect(
      buildConsentedCaptureBundle({
        consentGranted: false,
        sourceKind: 'invoice',
        fileName: 'inv-99.png',
        mimeType: 'image/png',
        rawBytes: bytes,
        draft,
      }),
    ).rejects.toThrow(/explicit opt-in consent/);

    const bundle = await buildConsentedCaptureBundle({
      consentGranted: true,
      sourceKind: 'invoice',
      fileName: 'inv-99.png',
      mimeType: 'image/png',
      rawBytes: bytes,
      draft,
      exportedAtIso: '2026-11-27T12:00:00Z',
    });
    expect(bundle.consentGranted).toBe(true);
    expect(bundle.document.sha256).toHaveLength(64);
    expect(bundle.document.base64Data).toBe('iVBORw==');
  });
});
