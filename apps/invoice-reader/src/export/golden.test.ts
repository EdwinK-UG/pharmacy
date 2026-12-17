import { describe, expect, it } from 'vitest';
import type { ReaderInvoice } from '../model/types.js';
import { DAWATILL_STANDARD_PROFILE } from './profiles.js';
import { buildCsvBytes } from './writer.js';

const GOLDEN_INVOICE: ReaderInvoice = {
  id: 'golden-1',
  supplierName: 'Nile Pharma Distributors',
  invoiceNo: 'NPD-2026-1001',
  invoiceDate: '2026-05-20',
  invoiceTotalUgx: 105000,
  notes: [],
  sourceTier: 'T3_CLOUD',
  readWith: 'cloud',
  lines: [
    {
      id: 'g1',
      lineNo: 1,
      description: 'Amoxicillin 500mg Caps',
      packText: '10x10',
      packBaseQty: 100,
      batchNo: 'AMX2605',
      expiryDate: '2028-05',
      qty: 2,
      unitCostUgx: 35000,
      lineTotalUgx: 70000,
      freeQty: 0,
      discountUgx: 0,
      taxUgx: 0,
      productCode: 'MED-AMX-500',
      matchedProductName: 'Amoxicillin 500mg Caps',
      matchedPackBaseQty: 100,
      isNonMedicine: false,
      uncertainFields: [],
      checkedFields: [],
      confirmed: true,
    },
    {
      id: 'g2',
      lineNo: 2,
      description: 'Oral Rehydration Salts, Lemon',
      packText: 'Box 25',
      packBaseQty: 25,
      batchNo: 'ORS2602',
      expiryDate: '2027-08',
      qty: 5,
      unitCostUgx: 7000,
      lineTotalUgx: 35000,
      freeQty: 1,
      discountUgx: 0,
      taxUgx: 0,
      productCode: 'MED-ORS-25',
      matchedProductName: 'Oral Rehydration Salts',
      matchedPackBaseQty: 25,
      isNonMedicine: false,
      uncertainFields: [],
      checkedFields: [],
      confirmed: true,
    },
  ],
};

const EXPECTED_GOLDEN_CSV =
  'Supplier,Invoice No,Invoice Date,Line No,Product Code,Description,Pack,Qty,Unit Cost UGX,Line Total UGX,Batch No,Expiry Date,Free Qty,Discount UGX,Tax UGX\r\n' +
  'Nile Pharma Distributors,NPD-2026-1001,2026-05-20,1,MED-AMX-500,Amoxicillin 500mg Caps,10x10,2,35000,70000,AMX2605,2028-05-31,0,0,0\r\n' +
  'Nile Pharma Distributors,NPD-2026-1001,2026-05-20,2,MED-ORS-25,"Oral Rehydration Salts, Lemon",Box 25,5,7000,35000,ORS2602,2027-08-31,1,0,0\r\n';

describe('DawaTill standard golden export', () => {
  it('produces byte-identical UTF-8 BOM CRLF output for the synthetic golden invoice', () => {
    const actual = buildCsvBytes(GOLDEN_INVOICE, DAWATILL_STANDARD_PROFILE);
    const body = new TextEncoder().encode(EXPECTED_GOLDEN_CSV);
    const expected = new Uint8Array(3 + body.length);
    expected[0] = 0xef;
    expected[1] = 0xbb;
    expected[2] = 0xbf;
    expected.set(body, 3);

    expect(actual).toEqual(expected);
  });
});
