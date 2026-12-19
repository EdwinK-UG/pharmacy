import * as XLSX from 'xlsx';
import { describe, expect, it, vi } from 'vitest';
import {
  inspectMoveInSpreadsheet,
  readMoveInSheets,
  readMoveInSpreadsheet,
  readXlsxSheetsRaw,
  type RawCell,
  type RawSheetData,
} from './spreadsheet.js';

/**
 * T27 PERF-8: the .xlsx reader reads dense rows by index and the worker parses a file once. The
 * cells must be exactly what the old reader (cell by cell through `encode_cell`) gave, and the
 * bundle and preview exactly as before. Synthetic data only.
 */

// Every call still reaches the real reader; the spy only counts them (PR #193 review).
vi.mock('xlsx', async (importOriginal) => {
  const real = await importOriginal<typeof import('xlsx')>();
  return { ...real, read: vi.fn(real.read) };
});

/** The old reader, as it was (non-dense workbook, one `encode_cell` lookup per cell). */
function referenceSheets(data: Uint8Array): RawSheetData[] {
  const workbook = XLSX.read(data, {
    type: 'array',
    cellDates: false,
    cellNF: true,
    cellText: false,
    raw: true,
  });
  const sheets: RawSheetData[] = [];
  for (const name of workbook.SheetNames) {
    const sheet = workbook.Sheets[name];
    if (!sheet) continue;
    const ref = sheet['!ref'];
    if (!ref) {
      sheets.push({ name, rows: [], formats: [] });
      continue;
    }
    const range = XLSX.utils.decode_range(ref);
    const rows: RawCell[][] = [];
    const formats: (string | null)[][] = [];
    for (let r = range.s.r; r <= range.e.r; r++) {
      const row: RawCell[] = [];
      const fmtRow: (string | null)[] = [];
      let hasAny = false;
      for (let c = range.s.c; c <= range.e.c; c++) {
        const cell = sheet[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined;
        if (!cell) {
          row.push(null);
          fmtRow.push(null);
          continue;
        }
        const z = typeof cell.z === 'string' ? cell.z : null;
        fmtRow.push(z);
        if (cell.t === 'e') {
          row.push(cell.w ?? (typeof cell.v === 'string' ? cell.v : '#VALUE!'));
          hasAny = true;
        } else if (cell.t === 'n') {
          row.push(typeof cell.v === 'number' ? cell.v : null);
          if (typeof cell.v === 'number') hasAny = true;
        } else if (cell.t === 'b') {
          row.push(Boolean(cell.v));
          hasAny = true;
        } else if (cell.t === 's') {
          const text = String(cell.v ?? '').trim();
          row.push(text.length > 0 ? text : null);
          if (text.length > 0) hasAny = true;
        } else if (cell.t === 'd' && cell.v instanceof Date) {
          row.push(cell.v.toISOString().slice(0, 10));
          hasAny = true;
        } else {
          row.push(null);
        }
      }
      if (hasAny) {
        rows.push(row);
        formats.push(fmtRow);
      }
    }
    sheets.push({ name, rows, formats });
  }
  return sheets;
}

function quirkyWorkbook(): Uint8Array {
  const wb = XLSX.utils.book_new();
  const inv = XLSX.utils.aoa_to_sheet([
    ['Pharmacy stock list (synthetic)'],
    [],
    [
      'Sno',
      'Brand Name',
      'Generic Name',
      'Formulatiopn',
      'Retail Price',
      'Wholesale Price',
      'Batch',
      'Cost Price',
      'Quantity Available',
      'Quantity Stocked',
      'Stock Date',
      'Expiry Date',
    ],
    [
      1001,
      'Zentamol 500mg',
      'Paracetamol',
      'Tablets',
      1000,
      800,
      'ZM-1',
      650.5,
      12,
      20,
      '01/11/26',
      46560,
    ],
    [1002, '  Aurexil Crème  ', '', 'Cream', '2,500', null, '', 1200, -3, 10, '', 'not a date'],
    [1003, 'Bexatril', 'Bexa', 'Syrup', 0, 0, 'BX', 0, 0, 0, '', -693626],
    [],
    [1004, 'Kovarin', null, 'Tablets', 1500.75, 1200, 'KV-9', 900, true, false, '', 0.5],
  ]);
  inv['L4'] = { t: 'n', v: 46560, z: 'dd/mm/yyyy' };
  inv['L8'] = { t: 'n', v: 46539, z: 'mm/yyyy' };
  inv['I5'] = { t: 'e', v: 0x0f, w: '#VALUE!' };
  inv['N12'] = { t: 's', v: 'far away cell' };
  inv['!ref'] = 'A1:N12';
  XLSX.utils.book_append_sheet(wb, inv, 'inventory');
  const sup = XLSX.utils.aoa_to_sheet([
    ['Name', 'Phone', 'Email'],
    ['Synthetic Supplies Ltd', '0700000000', 'orders@example.invalid'],
  ]);
  XLSX.utils.book_append_sheet(wb, sup, 'Suppliers');
  const empty = XLSX.utils.aoa_to_sheet([]);
  XLSX.utils.book_append_sheet(wb, empty, 'Empty');
  const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  return new Uint8Array(out);
}

describe('reading .xlsx once, by row index (T27 PERF-8)', () => {
  it('gives exactly the cells the old reader gave', () => {
    const data = quirkyWorkbook();
    expect(readXlsxSheetsRaw(data)).toEqual(referenceSheets(data));
  });

  it('a preview and a bundle from sheets read once are the same as from the file', async () => {
    const data = quirkyWorkbook();
    const input = { kind: 'xlsx' as const, data };
    const sheets = readMoveInSheets(input);
    expect(inspectMoveInSpreadsheet(input, sheets)).toEqual(inspectMoveInSpreadsheet(input));
    const opts = { fileName: 'synthetic.xlsx', asOf: '2026-12-01T15:00:00.000Z' };
    expect(await readMoveInSpreadsheet(input, { ...opts, sheets })).toEqual(
      await readMoveInSpreadsheet(input, opts),
    );
  });

  it('the worker’s steps parse the file once (PR #193 review)', async () => {
    const data = quirkyWorkbook();
    const input = { kind: 'xlsx' as const, data };
    const read = vi.mocked(XLSX.read);
    read.mockClear();
    // As `parse.worker.ts` does: the sheets, the preview, then the bundle from the same sheets.
    const sheets = readMoveInSheets(input);
    const preview = inspectMoveInSpreadsheet(input, sheets);
    expect(preview.isLayoutAExcel).toBe(true);
    await readMoveInSpreadsheet(input, {
      fileName: 'synthetic.xlsx',
      asOf: '2026-12-01T15:00:00.000Z',
      sheets,
    });
    expect(read).toHaveBeenCalledTimes(1);
  });
});
