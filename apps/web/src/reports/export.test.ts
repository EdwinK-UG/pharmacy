import type { ExportMetadata, SalesReport } from '@dawa/core';
import { makeWatermark, pdfInfoWatermark } from '@dawa/licensing';
import { strFromU8, unzipSync, unzlibSync } from 'fflate';
import { PDFDocument, type PDFRawStream } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { PDF_ROW_LIMIT, salesDocument } from './documents.js';
import { buildPdf, pdfSafe } from './export/pdf.js';
import { buildXlsx } from './export/xlsx.js';
import { buildXlsxOffThread, type XlsxWorkerResponse } from './export/xlsx-off-thread.js';
import { formatBps, formatCell, formatDay, groupDigits, reportFileName } from './format.js';
import type { ExportIdentity, ReportDocument } from './model.js';

const NOW = Date.parse('2026-11-28T09:30:00Z');
const IDENTITY: ExportIdentity = {
  tradingName: 'Titanium Family Medicare',
  legalName: 'TITANIUM FAMILY MEDICARE LIMITED',
  address: 'Masanafu, Sentema Road, Kampala',
  tin: null,
};
const META: ExportMetadata = {
  format: 'dawa-export',
  formatVersion: 1,
  deviceId: 'dev-1',
  exportedAt: new Date(NOW).toISOString(),
  licence: { licenceId: 'lic_pilot_0001', verified: true },
  watermark: makeWatermark('lic_pilot_0001', 'report', 'sales:2026-11-26_2026-11-27', NOW),
};

const SALES: SalesReport = {
  params: { fromDay: '2026-11-26', toDay: '2026-11-27', groupBy: 'product', channel: 'all' },
  rows: [
    {
      key: 'p1',
      label: 'Paracetamol 500mg Tablet',
      salesCount: 4,
      qtyBase: 262,
      revenueUgx: 119_900,
      costUgx: 92_000,
      profitUgx: 27_900,
      marginBps: 2327,
    },
    {
      key: 'p2',
      label: 'Amoxicillin “250” caps – 100',
      salesCount: 1,
      qtyBase: 20,
      revenueUgx: 8_000,
      costUgx: 2_000,
      profitUgx: 6_000,
      marginBps: 7500,
    },
  ],
  totals: {
    key: 'total',
    label: 'Total',
    salesCount: 5,
    qtyBase: 282,
    revenueUgx: 127_900,
    costUgx: 94_000,
    profitUgx: 33_900,
    marginBps: 2650,
  },
  costsHidden: false,
  uncostedLines: 0,
};

describe('report formatting', () => {
  it('formats integers, percentages and dates without floats', () => {
    expect(groupDigits(1234567)).toBe('1,234,567');
    expect(groupDigits(-1000)).toBe('-1,000');
    expect(groupDigits(0)).toBe('0');
    expect(formatBps(2557)).toBe('25.57%');
    expect(formatBps(-5)).toBe('-0.05%');
    expect(formatDay('2026-11-27')).toBe('27/11/2026');
    expect(formatCell('month', '2026-12')).toBe('12/2026');
    expect(formatCell('month', 'Already expired')).toBe('Already expired');
    // A hidden figure is a dash, never a zero.
    expect(formatCell('ugx', null)).toBe('–');
    expect(formatCell('ugx', 0)).toBe('0');
    expect(reportFileName('sales', '2026-11-26_2026-11-27', 'xlsx')).toBe(
      'sales-2026-11-26_2026-11-27.xlsx',
    );
  });
});

describe('Excel export', () => {
  it('writes integer money with a number format, a sheet per table and the licence watermark', async () => {
    const doc = salesDocument(SALES);
    const bytes = await buildXlsx(doc, IDENTITY, META, '28/11/2026 12:30');
    // A zip: PK header.
    expect([bytes[0], bytes[1]]).toEqual([0x50, 0x4b]);
    const files = unzipSync(bytes);
    expect(Object.keys(files)).toEqual(
      expect.arrayContaining([
        'xl/workbook.xml',
        'xl/worksheets/sheet1.xml',
        'docProps/core.xml',
        'docProps/custom.xml',
      ]),
    );
    const sheet = strFromU8(files['xl/worksheets/sheet1.xml'] ?? new Uint8Array());
    // Stored as plain integers: 119900, not 119,900 and not 119900.00.
    expect(sheet).toContain('<v>119900</v>');
    expect(sheet).toContain('<v>127900</v>');
    expect(sheet).not.toMatch(/<v>\d+\.\d+<\/v>.*119900/);
    const styles = strFromU8(files['xl/styles.xml'] ?? new Uint8Array());
    expect(styles).toContain('#,##0');
    expect(styles).toContain('0.00%');
    // The watermark is in the document properties, not in a cell.
    const core = strFromU8(files['docProps/core.xml'] ?? new Uint8Array());
    expect(core).toContain('lic_pilot_0001');
    expect(core).toContain(META.watermark.tag);
    const custom = strFromU8(files['docProps/custom.xml'] ?? new Uint8Array());
    expect(custom).toContain('name="DawaLicenceId"');
    expect(custom).toContain('lic_pilot_0001');
    const shared = strFromU8(files['xl/sharedStrings.xml'] ?? new Uint8Array());
    expect(shared).not.toContain(META.watermark.tag);
    expect(shared).toContain('Sales and gross profit');
    expect(shared).toContain('Titanium Family Medicare');
    // Content types and relationships wire the new parts in.
    expect(strFromU8(files['[Content_Types].xml'] ?? new Uint8Array())).toContain(
      '/docProps/custom.xml',
    );
    expect(strFromU8(files['_rels/.rels'] ?? new Uint8Array())).toContain('docProps/core.xml');
  });

  it('leaves a hidden cost empty rather than writing a zero', async () => {
    const hidden: SalesReport = {
      ...SALES,
      costsHidden: true,
      rows: SALES.rows.map((r) => ({ ...r, costUgx: null, profitUgx: null, marginBps: null })),
      totals: { ...SALES.totals, costUgx: null, profitUgx: null, marginBps: null },
    };
    const bytes = await buildXlsx(salesDocument(hidden), IDENTITY, META, 'now');
    const sheet = strFromU8(unzipSync(bytes)['xl/worksheets/sheet1.xml'] ?? new Uint8Array());
    expect(sheet).not.toContain('<v>92000</v>');
    expect(sheet).not.toContain('<v>27900</v>');
    const shared = strFromU8(unzipSync(bytes)['xl/sharedStrings.xml'] ?? new Uint8Array());
    expect(shared).toContain('Cost and profit are hidden');
  });
});

describe('PDF export', () => {
  it('is a valid PDF carrying the licence watermark in its document information', async () => {
    const bytes = await buildPdf(salesDocument(SALES), IDENTITY, META, '28/11/2026 12:30');
    expect(strFromU8(bytes.slice(0, 5))).toBe('%PDF-');
    const raw = Buffer.from(bytes).toString('latin1');
    // pdfInfoWatermark fields, as hex strings in the information dictionary.
    for (const key of Object.keys(pdfInfoWatermark(META.watermark)).filter(
      (k) => k !== 'Keywords',
    )) {
      expect(raw).toContain(`/${key}`);
    }
    const hex = (s: string) =>
      Buffer.from('﻿' + s, 'utf16le')
        .swap16()
        .toString('hex')
        .toUpperCase();
    expect(raw.toUpperCase()).toContain(hex(META.watermark.tag));
    const re = await PDFDocument.load(bytes);
    expect(re.getPageCount()).toBe(1);
    expect(re.getTitle()).toBe('Sales and gross profit');
    expect(re.getAuthor()).toBe('Titanium Family Medicare');
    expect(re.getKeywords()).toContain('lic_pilot_0001');
    expect(re.getKeywords()).toContain(META.watermark.tag);
    expect(re.getCreationDate()?.toISOString()).toBe(META.exportedAt);
  });

  it('is deterministic for the same input', async () => {
    const a = await buildPdf(salesDocument(SALES), IDENTITY, META, 'x');
    const b = await buildPdf(salesDocument(SALES), IDENTITY, META, 'x');
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it('survives characters the built-in fonts cannot draw, and paginates long tables', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => [
      `Item ${String(i)} “q” – ≥ 😀`,
      i,
      i * 1000,
    ]);
    const doc: ReportDocument = {
      kind: 'stock-valuation',
      title: 'Stock valuation',
      subtitle: 'As at 28/11/2026',
      notes: ['A long note. '.repeat(40)],
      tables: [
        {
          columns: [
            { header: 'Product', kind: 'text', weight: 3 },
            { header: 'Units', kind: 'int' },
            { header: 'Value (UGX)', kind: 'ugx' },
          ],
          rows,
          totals: ['Total', 1, 2],
        },
      ],
    };
    const bytes = await buildPdf(doc, IDENTITY, META, 'x');
    const re = await PDFDocument.load(bytes);
    expect(re.getPageCount()).toBeGreaterThan(3);
    expect(re.getPage(0).getWidth()).toBeLessThan(re.getPage(0).getHeight());
  });

  it('caps a huge table in the PDF and says so; wide tables go landscape', async () => {
    const rows = Array.from({ length: PDF_ROW_LIMIT + 50 }, (_, i) => [
      `Row ${String(i)}`,
      i,
      i,
      i,
      i,
      i,
      i,
    ]);
    const doc: ReportDocument = {
      kind: 'sales',
      title: 'Big',
      subtitle: 's',
      notes: [],
      tables: [
        {
          columns: ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((h, j) => ({
            header: h,
            kind: j === 0 ? ('text' as const) : ('int' as const),
          })),
          rows,
        },
      ],
    };
    const bytes = await buildPdf(doc, IDENTITY, META, 'x');
    const re = await PDFDocument.load(bytes);
    expect(re.getPage(0).getWidth()).toBeGreaterThan(re.getPage(0).getHeight());
    expect(re.getPageCount()).toBeLessThan(200);
  });

  it('replaces unencodable characters', async () => {
    const pdf = await PDFDocument.create();
    const { StandardFonts } = await import('pdf-lib');
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    expect(pdfSafe(font, 'A – B “x” 😀')).toBe('A - B "x" ?');
  });
});

describe('the TEST stamp on exports (ADR-016)', () => {
  const STAMPED: ExportMetadata = { ...META, testStamp: 'TEST — NOT FOR SALE' };

  it('Excel: the first row of every sheet and the document properties say TEST', async () => {
    const files = unzipSync(await buildXlsx(salesDocument(SALES), IDENTITY, STAMPED, 'now'));
    const shared = strFromU8(files['xl/sharedStrings.xml'] ?? new Uint8Array());
    expect(shared).toContain('TEST — NOT FOR SALE');
    expect(strFromU8(files['docProps/core.xml'] ?? new Uint8Array())).toContain(
      'TEST — NOT FOR SALE',
    );
    expect(strFromU8(files['docProps/custom.xml'] ?? new Uint8Array())).toContain('DawaTestBuild');
  });

  it('PDF: stamped at the top and on the footer of every page, in the title too', async () => {
    const bytes = await buildPdf(salesDocument(SALES), IDENTITY, STAMPED, 'x');
    const re = await PDFDocument.load(bytes);
    expect(re.getTitle()).toContain('TEST');
    const arr = re.getPage(0).node.normalizedEntries().Contents;
    const text = (arr?.asArray() ?? [])
      .map((ref) =>
        Buffer.from(unzlibSync((re.context.lookup(ref) as PDFRawStream).getContents())).toString(
          'latin1',
        ),
      )
      .join('\n');
    // Standard-font text is written as hex strings: "TEST" is 54455354. Top line and footer.
    expect(text.toUpperCase().split('54455354').length - 1).toBeGreaterThanOrEqual(2);
  });

  it('a production export (no stamp) is unchanged: nothing says TEST', async () => {
    const files = unzipSync(await buildXlsx(salesDocument(SALES), IDENTITY, META, 'now'));
    expect(strFromU8(files['xl/sharedStrings.xml'] ?? new Uint8Array())).not.toContain('TEST');
    expect(strFromU8(files['docProps/custom.xml'] ?? new Uint8Array())).not.toContain(
      'DawaTestBuild',
    );
    const re = await PDFDocument.load(await buildPdf(salesDocument(SALES), IDENTITY, META, 'x'));
    expect(re.getTitle()).toBe('Sales and gross profit');
  });
});

/** A stand-in for the export worker: answers each request with `reply`, or fails to load. */
function fakeWorker(reply: (req: unknown) => XlsxWorkerResponse | 'load-error') {
  const w = {
    terminated: false,
    posted: [] as unknown[],
    onmessage: null as ((e: { data: XlsxWorkerResponse }) => void) | null,
    onerror: null as ((e: { preventDefault: () => void }) => void) | null,
    postMessage(req: unknown) {
      this.posted.push(req);
      const answer = reply(req);
      queueMicrotask(() => {
        if (answer === 'load-error') this.onerror?.({ preventDefault: () => undefined });
        else this.onmessage?.({ data: answer });
      });
    },
    terminate() {
      this.terminated = true;
    },
  };
  return w;
}

describe('Excel export away from the screen (review R4-P2)', () => {
  const req = { doc: salesDocument(SALES), identity: IDENTITY, meta: META, stamp: 'now' };

  it('hands the workbook to the worker and returns its bytes', async () => {
    const bytes = new Uint8Array([80, 75, 3, 4]);
    const w = fakeWorker(() => ({ ok: true, bytes }));
    const out = await buildXlsxOffThread(req, () => w as unknown as Worker);
    expect(out).toBe(bytes);
    expect(w.posted).toEqual([req]);
    expect(w.terminated).toBe(true);
  });

  it('reports an error from the workbook itself', async () => {
    const w = fakeWorker(() => ({ ok: false, message: 'too many sheets' }));
    await expect(buildXlsxOffThread(req, () => w as unknown as Worker)).rejects.toThrow(
      'too many sheets',
    );
    expect(w.terminated).toBe(true);
  });

  it('builds the same file here when the worker cannot load or start', async () => {
    const expected = unzipSync(await buildXlsx(req.doc, IDENTITY, META, 'now'));
    const w = fakeWorker(() => 'load-error');
    for (const start of [() => w as unknown as Worker, () => null]) {
      const files = unzipSync(await buildXlsxOffThread(req, start));
      expect(Object.keys(files).sort()).toEqual(Object.keys(expected).sort());
      expect(strFromU8(files['docProps/custom.xml'] ?? new Uint8Array())).toContain(
        META.watermark.licenceId,
      );
    }
    expect(w.terminated).toBe(true);
  });
});
