import { describe, expect, it } from 'vitest';
import {
  BackgroundPrintQueue,
  formatEscPosReceipt,
  formatReceiptHtml,
  formatReceiptText,
  MockPrinterTransport,
  type ReceiptDocument,
} from './index.js';

describe('@dawa/print ESC/POS & non-blocking BackgroundPrintQueue', () => {
  const sampleDoc: ReceiptDocument = {
    tradingName: 'Dawa Pharmacy',
    legalName: 'DAWA DEMO PHARMACY LIMITED',
    address: 'Kampala, Uganda',
    tin: null, // Pilot has no TIN — must NOT print a TIN line
    receiptNumber: 'RCP-POS1-000001',
    issuedAtIso: '2026-11-27T09:15:00.000Z',
    cashierName: 'Cashier 1',
    lines: [
      {
        name: 'Panadol 500mg',
        qty: 1,
        unitLabel: 'strip',
        unitPriceUgx: 2500,
        lineTotalUgx: 2500,
        labelInstructions: 'Take 1 tablet 3 times a day for 5 days',
      },
    ],
    subtotalUgx: 2500,
    discountUgx: 0,
    roundingUgx: 0,
    totalUgx: 2500,
    payments: [{ method: 'cash', amountUgx: 5000 }],
    changeUgx: 2500,
  };

  it('omits TIN when null, includes TIN when set, and emits valid ESC/POS init + cut bytes', () => {
    const textNoTin = formatReceiptText(sampleDoc);
    expect(textNoTin).not.toContain('TIN:');
    expect(textNoTin).toContain('Panadol 500mg');
    expect(textNoTin).toContain('DOSAGE INSTRUCTIONS');
    expect(textNoTin).toContain('Take 1 tablet 3 times a day for 5 days');

    const textWithTin = formatReceiptText({ ...sampleDoc, tin: '1000123456' });
    expect(textWithTin).toContain('TIN: 1000123456');

    const escPos = formatEscPosReceipt(sampleDoc);
    expect(escPos[0]).toBe(0x1b);
    expect(escPos[1]).toBe(0x40);
    expect(escPos[escPos.length - 4]).toBe(0x1d);
    expect(escPos[escPos.length - 3]).toBe(0x56);

    const html = formatReceiptHtml(sampleDoc);
    expect(html).toContain('RCP-POS1-000001');
  });

  it('prints receipts asynchronously via BackgroundPrintQueue without blocking caller', async () => {
    const transport = new MockPrinterTransport();
    const queue = new BackgroundPrintQueue(transport);

    const job = queue.enqueue(sampleDoc);
    expect(job.receiptNumber).toBe('RCP-POS1-000001');

    // Allow microtask queue to drain
    await new Promise((r) => setTimeout(r, 10));
    expect(transport.printed).toHaveLength(1);
    expect(queue.getRecentJobs()[0]?.status).toBe('printed');
  });
});
