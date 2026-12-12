import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { extractInvoiceFromTableRows, inferColumnMapping, parseXlsxBuffer } from './tabular.js';

/** An .xlsx made the way a supplier's Excel saves it: dates are numbers with a date format. */
function xlsx(rows: unknown[][], formats: Record<string, string>): Uint8Array {
  const ws = XLSX.utils.aoa_to_sheet(rows);
  for (const [address, z] of Object.entries(formats)) {
    const cell = ws[address] as XLSX.CellObject | undefined;
    if (cell) cell.z = z;
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Invoice');
  return new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
}

/** Excel's day number of a calendar date (1900 system). */
const serial = (y: number, m: number, d: number) =>
  Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86_400_000);

describe('XLSX supplier invoices: date-typed expiry cells (review R5-S1)', () => {
  const rows = [
    ['Description', 'Batch', 'Expiry', 'Qty', 'Rate', 'Amount'],
    ['Amoxicillin 500mg caps', 'AM1', serial(2027, 6, 30), 10, 1500, 15000],
    ['Paracetamol 500mg tabs', 'PA1', serial(2027, 2, 3), 20, 100, 2000],
    ['Metformin 500mg tabs', 'ME1', serial(2028, 9, 14), 5, 200, 1000],
    ['ORS sachets', 'OR1', serial(2027, 11, 1), 4, 500, 2000],
  ];
  const formats = {
    C2: 'dd/mm/yyyy',
    // Excel's built-in short date, shown US style: the day must not swap with the month.
    C3: 'm/d/yy',
    C4: '[$-409]d-mmm-yyyy;@',
    // Month and year only: the expiry is the month's last day.
    C5: 'mmm-yy',
    D2: '#,##0',
    E2: '#,##0.00',
  };

  it('reads each expiry as its date, a month-only one as the month end', () => {
    const table = parseXlsxBuffer(xlsx(rows, formats));
    expect(table.slice(1).map((r) => r[2])).toEqual([
      '2027-06-30',
      '2027-02-03',
      '2028-09-14',
      '2027-11',
    ]);
    const draft = extractInvoiceFromTableRows(table, inferColumnMapping(table[0] ?? []), {
      sourceTier: 'T0_XLSX',
    });
    expect(draft.lines.map((l) => l.expiryDate)).toEqual([
      '2027-06-30',
      '2027-02-03',
      '2028-09-14',
      '2027-11-30',
    ]);
  });

  it('numbers that are not dates stay numbers, and a time of day is not made a date', () => {
    const table = parseXlsxBuffer(
      xlsx(
        [
          ['Qty', 'Rate', 'Time', 'Plain'],
          [1200, 18500, 0.5, 46568],
        ],
        { A2: '#,##0', B2: '"UGX" #,##0', C2: 'hh:mm', D2: 'General' },
      ),
    );
    expect(table[1]?.[0]).not.toMatch(/-/);
    expect(table[1]?.[1]).not.toMatch(/^\d{4}-/);
    expect(table[1]?.[2]).not.toMatch(/^\d{4}-/);
    expect(table[1]?.[3]).toBe('46568');
  });
});
