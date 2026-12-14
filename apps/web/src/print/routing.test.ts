import { MockPrinterTransport, labelDocumentsFromReceipt } from '@dawa/print';
import type { ReceiptDocument } from '@dawa/print';
import { beforeEach, describe, expect, it } from 'vitest';
import { getDirectPrintFallback } from './desktop-printing.js';
import { testLabelBytes, testReceiptBytes } from './test-prints.js';
import { SettingsRoutedTransport } from './queue.js';
import { DEFAULT_PRINT_SETTINGS, type PrintSettings } from './print-settings.js';

const receipt: ReceiptDocument = {
  tradingName: 'Sample Ridge Pharmacy',
  legalName: null,
  address: 'Sample Road, Kampala',
  tin: null,
  receiptNumber: 'RCP-1',
  issuedAtIso: '2026-11-28T09:15:00.000Z',
  cashierName: 'Cash',
  lines: [
    {
      name: 'Panadol 500mg',
      qty: 10,
      unitLabel: 'tablet',
      unitPriceUgx: 250,
      lineTotalUgx: 2500,
      labelInstructions: 'Take 2 tablets 3 times a day for 5 days',
    },
  ],
  subtotalUgx: 2500,
  discountUgx: 0,
  roundingUgx: 0,
  totalUgx: 2500,
  payments: [{ method: 'cash', amountUgx: 2500 }],
  changeUgx: 0,
};

interface Sent {
  printer: string;
  doc: string;
  text: string;
}

function setup(settings: Partial<PrintSettings>, opts: { fail?: boolean; direct?: boolean } = {}) {
  const dialog = new MockPrinterTransport();
  const sent: Sent[] = [];
  const t = new SettingsRoutedTransport(
    dialog,
    () => ({ ...DEFAULT_PRINT_SETTINGS, ...settings }),
    (printer, doc, bytes) => {
      if (opts.fail) return Promise.reject(new Error(`Printer "${printer}" was not found`));
      sent.push({ printer, doc, text: new TextDecoder().decode(bytes) });
      return Promise.resolve();
    },
    () => opts.direct ?? true,
  );
  return { t, dialog, sent };
}

beforeEach(() => {
  // a success clears any earlier fallback note
  const { t } = setup({ receiptPrinter: 'P' });
  return t.printReceipt(receipt);
});

describe('direct printing with the print dialog as the fallback (final review B, item 5)', () => {
  it('no printer name: the print dialog, as before', async () => {
    const { t, dialog, sent } = setup({});
    await t.printReceipt(receipt);
    await t.printLabels(labelDocumentsFromReceipt(receipt), '50x30');
    expect(sent).toHaveLength(0);
    expect(dialog.printed).toHaveLength(1);
    expect(dialog.labels).toHaveLength(1);
  });

  it('a named receipt printer gets ESC/POS bytes and the dialog stays closed', async () => {
    const { t, dialog, sent } = setup({ receiptPrinter: 'EPSON TM-T20' });
    await t.printReceipt(receipt);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.printer).toBe('EPSON TM-T20');
    expect(sent[0]?.doc).toBe('Receipt RCP-1');
    expect(sent[0]?.text.startsWith('\x1b@')).toBe(true);
    expect(sent[0]?.text).toContain('Panadol 500mg');
    expect(dialog.printed).toHaveLength(0);
  });

  it('a named label printer gets TSPL (default) or ESC/POS, and the dialog stays closed', async () => {
    const tspl = setup({ labelPrinter: 'Xprinter XP-365B' });
    await tspl.t.printLabels(labelDocumentsFromReceipt(receipt), '50x30');
    expect(tspl.sent[0]?.printer).toBe('Xprinter XP-365B');
    expect(tspl.sent[0]?.text.startsWith('SIZE 50 mm,30 mm\r\n')).toBe(true);
    expect(tspl.dialog.labels).toHaveLength(0);

    const esc = setup({ labelPrinter: 'Other', labelLanguage: 'escpos' });
    await esc.t.printLabels(labelDocumentsFromReceipt(receipt), '60x40');
    expect(esc.sent[0]?.text.startsWith('\x1b@')).toBe(true);
  });

  it('a printer that is not found falls back to the dialog and says why', async () => {
    const { t, dialog } = setup({ receiptPrinter: 'Gone' }, { fail: true });
    await t.printReceipt(receipt);
    expect(dialog.printed).toHaveLength(1);
    expect(getDirectPrintFallback()?.message).toBe('Printer "Gone" was not found');
    expect(getDirectPrintFallback()?.kind).toBe('receipt');
    // the next successful direct print clears the note
    const ok = setup({ receiptPrinter: 'Back' });
    await ok.t.printReceipt(receipt);
    expect(getDirectPrintFallback()).toBeNull();
  });

  it('in a browser (no desktop shell) names are ignored: the dialog is used', async () => {
    const { t, dialog, sent } = setup(
      { receiptPrinter: 'EPSON', labelPrinter: 'Xprinter' },
      { direct: false },
    );
    await t.printReceipt(receipt);
    await t.printLabels(labelDocumentsFromReceipt(receipt), '50x30');
    expect(sent).toHaveLength(0);
    expect(dialog.printed).toHaveLength(1);
    expect(dialog.labels).toHaveLength(1);
  });

  it('reads the settings per job, so changing the printer needs no restart', async () => {
    let current: Partial<PrintSettings> = {};
    const dialog = new MockPrinterTransport();
    const sent: string[] = [];
    const t = new SettingsRoutedTransport(
      dialog,
      () => ({ ...DEFAULT_PRINT_SETTINGS, ...current }),
      (printer) => {
        sent.push(printer);
        return Promise.resolve();
      },
      () => true,
    );
    await t.printReceipt(receipt);
    current = { receiptPrinter: 'A' };
    await t.printReceipt(receipt);
    current = { receiptPrinter: 'B' };
    await t.printReceipt(receipt);
    expect(dialog.printed).toHaveLength(1);
    expect(sent).toEqual(['A', 'B']);
  });
});

describe('test prints (Print setup)', () => {
  const text = (b: Uint8Array) => new TextDecoder().decode(b);
  it('the test receipt is ESC/POS and carries no sale data', () => {
    const t = text(testReceiptBytes());
    expect(t.startsWith('\x1b@')).toBe(true);
    expect(t).toContain('Test print');
    expect(t).not.toMatch(/RCP|UGX/);
  });

  it('the test label follows the printer language and the chosen stock size', () => {
    expect(text(testLabelBytes({ ...DEFAULT_PRINT_SETTINGS, labelSize: '60x40' }))).toContain(
      'SIZE 60 mm,40 mm',
    );
    expect(text(testLabelBytes(DEFAULT_PRINT_SETTINGS))).toContain('SIZE 50 mm,30 mm'); // no stock chosen yet
    expect(
      text(testLabelBytes({ ...DEFAULT_PRINT_SETTINGS, labelLanguage: 'escpos' })).startsWith(
        '\x1b@',
      ),
    ).toBe(true);
  });
});
