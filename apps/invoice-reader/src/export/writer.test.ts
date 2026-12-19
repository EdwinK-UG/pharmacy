import { parseXlsxBuffer } from '@dawa/ingest';
import { describe, expect, it } from 'vitest';
import type { DateFormatPattern, ExportProfile, ReaderInvoice } from '../model/types.js';
import { DAWATILL_STANDARD_PROFILE } from './profiles.js';
import {
  buildCsvBytes,
  buildCsvText,
  buildPreviewRows,
  buildXlsxBytes,
  ExportBlockedError,
  findMissingPackSizeLines,
  findWindows1252Issues,
  formatDateValue,
  neutraliseFormula,
} from './writer.js';

function sampleInvoice(): ReaderInvoice {
  return {
    id: 'inv-1',
    supplierName: 'Sample Supplier Ltd',
    invoiceNo: 'SMP-2026-042',
    invoiceDate: '2026-06-15',
    invoiceTotalUgx: 92500,
    notes: [],
    sourceTier: 'T3_CLOUD',
    readWith: 'cloud',
    lines: [
      {
        id: 'l1',
        lineNo: 1,
        description: 'Paracétamol 500mg Tabs',
        packText: '10x10',
        packBaseQty: 100,
        batchNo: 'PCM2601',
        expiryDate: '2028-02',
        qty: 3,
        unitCostUgx: 12500,
        lineTotalUgx: 37500,
        freeQty: 1,
        discountUgx: 0,
        taxUgx: 0,
        productCode: 'SKU-100',
        matchedProductName: 'Paracetamol 500mg',
        matchedPackBaseQty: 100,
        isNonMedicine: false,
        uncertainFields: [],
        checkedFields: [],
        confirmed: true,
      },
      {
        id: 'l2',
        lineNo: 2,
        description: '=CMD("bad")',
        packText: null,
        packBaseQty: null,
        batchNo: 'AMX2609',
        expiryDate: '2027-11',
        qty: 2,
        unitCostUgx: 27500,
        lineTotalUgx: 55000,
        freeQty: null,
        discountUgx: null,
        taxUgx: null,
        productCode: null,
        matchedProductName: null,
        matchedPackBaseQty: null,
        isNonMedicine: false,
        uncertainFields: [],
        checkedFields: [],
        confirmed: true,
      },
    ],
  };
}

describe('formatDateValue', () => {
  const expected: Record<DateFormatPattern, string> = {
    'YYYY-MM-DD': '2026-06-15',
    'DD/MM/YYYY': '15/06/2026',
    'MM/DD/YYYY': '06/15/2026',
    'DD-MM-YYYY': '15-06-2026',
    'DD-MMM-YY': '15-Jun-26',
    'MM/YYYY': '06/2026',
    'YYYY-MM': '2026-06',
  };

  for (const [pattern, out] of Object.entries(expected) as Array<[DateFormatPattern, string]>) {
    it(`formats ${pattern}`, () => {
      expect(formatDateValue('2026-06-15', pattern, 'last')).toBe(out);
    });
  }

  it('expands month-only expiry to last day of month (including leap year Feb)', () => {
    expect(formatDateValue('2028-02', 'YYYY-MM-DD', 'last')).toBe('2028-02-29');
    expect(formatDateValue('2027-02', 'YYYY-MM-DD', 'last')).toBe('2027-02-28');
    expect(formatDateValue('2028-02', 'YYYY-MM-DD', 'first')).toBe('2028-02-01');
  });
});

describe('neutraliseFormula', () => {
  it('prefixes spreadsheet formula starters on text values', () => {
    for (const prefix of ['=', '+', '-', '@', '\t', '\r']) {
      expect(neutraliseFormula(`${prefix}1+1`)).toBe(`'${prefix}1+1`);
    }
    expect(neutraliseFormula('Amoxicillin 500mg')).toBe('Amoxicillin 500mg');
  });
});

describe('CSV export writer', () => {
  it('supports comma, semicolon, and tab delimiters', () => {
    const inv = sampleInvoice();
    for (const delimiter of [',', ';', '\t'] as const) {
      const profile: ExportProfile = {
        ...DAWATILL_STANDARD_PROFILE,
        delimiter,
        columns: [
          { header: 'Code', source: 'productCode' },
          { header: 'Qty', source: 'qty' },
        ],
      };
      const csv = buildCsvText(inv, profile);
      expect(csv).toBe(`Code${delimiter}Qty\r\nSKU-100${delimiter}3\r\n${delimiter}2\r\n`);
    }
  });

  it('writes UTF-8, UTF-8 BOM, and Windows-1252 bytes accurately', () => {
    const inv = sampleInvoice();
    const baseProfile: ExportProfile = {
      ...DAWATILL_STANDARD_PROFILE,
      includeHeaderRow: false,
      lineEnding: 'lf',
      columns: [
        { header: 'Desc', source: 'description' },
        { header: 'Note', source: 'constant', constant: '€10' },
      ],
    };

    const utf8Bom = buildCsvBytes(inv, { ...baseProfile, encoding: 'utf-8-bom' });
    expect(Array.from(utf8Bom.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);

    const utf8 = buildCsvBytes(inv, { ...baseProfile, encoding: 'utf-8' });
    expect(utf8[0]).not.toBe(0xef);

    const cp1252 = buildCsvBytes(inv, { ...baseProfile, encoding: 'windows-1252' });
    // 'é' in Paracétamol is 0xE9 in Windows-1252, '€' is 0x80
    expect(Array.from(cp1252)).toContain(0xe9);
    expect(Array.from(cp1252)).toContain(0x80);
  });

  it('reports lines and characters that cannot be represented in Windows-1252', () => {
    const inv = sampleInvoice();
    const first = inv.lines[0];
    const second = inv.lines[1];
    if (first) first.description = 'Paracétamol 500mg €';
    if (second) second.description = 'Test Item ✓ ≤5mg';

    const winProfile: ExportProfile = {
      ...DAWATILL_STANDARD_PROFILE,
      encoding: 'windows-1252',
      columns: [{ header: 'Description', source: 'description' }],
    };

    const issues = findWindows1252Issues(inv, winProfile);
    expect(issues).toEqual([{ lineNo: 2, column: 'Description', chars: ['✓', '≤'] }]);

    // UTF-8 profiles report zero Windows-1252 issues
    expect(findWindows1252Issues(inv, { ...winProfile, encoding: 'utf-8-bom' })).toEqual([]);
  });

  it('supports CRLF vs LF and quoteRule always vs as-needed', () => {
    const inv = sampleInvoice();
    const profile: ExportProfile = {
      ...DAWATILL_STANDARD_PROFILE,
      lineEnding: 'lf',
      quoteRule: 'always',
      columns: [
        { header: 'Code', source: 'productCode' },
        { header: 'Qty', source: 'qty' },
      ],
    };
    const csv = buildCsvText(inv, profile);
    expect(csv).not.toContain('\r\n');
    expect(csv).toBe('"Code","Qty"\n"SKU-100","3"\n"","2"\n');
  });

  it('neutralises formulas in text columns but never in numeric columns', () => {
    const inv = sampleInvoice();
    const firstLine = inv.lines[0];
    if (firstLine) firstLine.discountUgx = -500;
    const profile: ExportProfile = {
      ...DAWATILL_STANDARD_PROFILE,
      lineEnding: 'lf',
      columns: [
        { header: 'Desc', source: 'description' },
        { header: 'Discount', source: 'discountUgx' },
      ],
    };
    const csv = buildCsvText(inv, profile);
    expect(csv).toContain(`"'=CMD(""bad"")",`);
    expect(csv).toContain('Paracétamol 500mg Tabs,-500');
  });

  it('leaves base-unit cells blank and blocks CSV & XLSX export when pack size is missing', async () => {
    const inv = sampleInvoice();
    const profile: ExportProfile = {
      ...DAWATILL_STANDARD_PROFILE,
      lineEnding: 'lf',
      moneyThousandsSeparator: true,
      columns: [
        { header: 'BaseQty', source: 'qtyInBaseUnits' },
        { header: 'PerBase', source: 'unitCostPerBaseUnit' },
        { header: 'Total', source: 'lineTotalUgx' },
      ],
    };

    // Line 2 has no pack size: preview must leave BaseQty and PerBase BLANK (never per-pack numbers)
    const preview = buildPreviewRows(inv, profile, 3);
    expect(preview.rows[0]).toEqual(['300', '125', '37,500']);
    expect(preview.rows[1]).toEqual(['', '', '55,000']);

    // Flagged as missing pack size and BOTH CSV and XLSX exports are blocked
    expect(findMissingPackSizeLines(inv, profile).map((l) => l.lineNo)).toEqual([2]);
    expect(() => buildCsvText(inv, profile)).toThrow(ExportBlockedError);
    await expect(buildXlsxBytes(inv, { ...profile, format: 'xlsx' })).rejects.toThrow(
      ExportBlockedError,
    );

    // Once line 2 has a pack size (e.g. 25), export succeeds with true base-unit math
    const second = inv.lines[1];
    if (second) second.packBaseQty = 25;
    expect(findMissingPackSizeLines(inv, profile)).toEqual([]);
    const csv = buildCsvText(inv, profile);
    const rows = csv.trim().split('\n');
    expect(rows[1]).toBe('300,125,"37,500"');
    // Line 2: qty 2 * 25 = 50; unitCost 27500 / 25 = 1,100; total 55,000
    expect(rows[2]).toBe('50,"1,100","55,000"');

    // A volume-only liquid pack ("100ml" -> packBaseQty = 1 bottle) exports 1 base unit per bottle
    if (second) {
      second.packText = '100ml';
      second.packBaseQty = 1;
    }
    const liquidRows = buildCsvText(inv, profile).trim().split('\n');
    expect(liquidRows[2]).toBe('2,"27,500","55,000"');
  });

  it('enforces unmatchedLines block, blank-code, and omit modes', () => {
    const inv = sampleInvoice();
    const cols = [
      { header: 'Code', source: 'productCode' as const },
      { header: 'Qty', source: 'qty' as const },
    ];

    expect(() =>
      buildCsvText(inv, {
        ...DAWATILL_STANDARD_PROFILE,
        unmatchedLines: 'block',
        columns: cols,
      }),
    ).toThrow(ExportBlockedError);

    const blankCsv = buildCsvText(inv, {
      ...DAWATILL_STANDARD_PROFILE,
      lineEnding: 'lf',
      unmatchedLines: 'blank-code',
      columns: cols,
    });
    expect(blankCsv.trim().split('\n')).toEqual(['Code,Qty', 'SKU-100,3', ',2']);

    const omitCsv = buildCsvText(inv, {
      ...DAWATILL_STANDARD_PROFILE,
      lineEnding: 'lf',
      unmatchedLines: 'omit',
      columns: cols,
    });
    expect(omitCsv.trim().split('\n')).toEqual(['Code,Qty', 'SKU-100,3']);
  });

  it('supports header-block layout', () => {
    const inv = sampleInvoice();
    const csv = buildCsvText(inv, {
      ...DAWATILL_STANDARD_PROFILE,
      layout: 'header-block',
      lineEnding: 'lf',
      columns: [{ header: 'Code', source: 'productCode' }],
    });
    expect(csv.startsWith('Supplier,Sample Supplier Ltd\nInvoice No,SMP-2026-042\n')).toBe(true);
  });
});

describe('XLSX export writer', () => {
  it('writes a valid .xlsx workbook readable back by parseXlsxBuffer', async () => {
    const inv = sampleInvoice();
    const profile: ExportProfile = {
      ...DAWATILL_STANDARD_PROFILE,
      format: 'xlsx',
      columns: [
        { header: 'Product Code', source: 'productCode' },
        { header: 'Description', source: 'description' },
        { header: 'Qty', source: 'qty' },
        { header: 'Expiry Date', source: 'expiryDate' },
      ],
    };
    const bytes = await buildXlsxBytes(inv, profile);
    // ZIP magic bytes PK\x03\x04
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);

    const copy = bytes.slice().buffer;
    const rows = parseXlsxBuffer(copy);
    expect(rows[0]).toEqual(['Product Code', 'Description', 'Qty', 'Expiry Date']);
    expect(rows[1]).toEqual(['SKU-100', 'Paracétamol 500mg Tabs', '3', '2028-02-29']);
    expect(rows[2]).toEqual(['', `'=CMD("bad")`, '2', '2027-11-30']);
  });
});
