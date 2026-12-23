import { expect, it } from 'vitest';
import { extractInvoiceFromTableRows, inferColumnMapping, parseCsvText } from '@dawa/ingest';
import { NON_DRUG_ITEMS } from '@dawa/core/reference';
import { practiceInvoice } from './practice-invoice.js';

it('maps the practice file in Receive and leaves the three demo items for verification', () => {
  const rows = parseCsvText(practiceInvoice);
  const draft = extractInvoiceFromTableRows(rows, inferColumnMapping(rows[0] ?? []), {
    sourceTier: 'T0_CSV',
    supplierName: 'Demo Supplies',
    invoiceNo: 'TEST-001',
    invoiceDate: '2026-12-01',
  });
  expect(draft.lines.map((l) => l.receivedQty)).toEqual([10, 12, 15]);
  expect(draft.lines.reduce((total, l) => total + l.lineTotalUgx, 0)).toBe(82000);
  for (const line of draft.lines) {
    expect(NON_DRUG_ITEMS.some((item) => item.name === line.description)).toBe(true);
    expect(line).toMatchObject({ packBaseQty: 1, verified: false, expiryDate: '2035-12-31' });
    expect(line.receivedQty * line.unitCostUgx).toBe(line.lineTotalUgx);
  }
});
