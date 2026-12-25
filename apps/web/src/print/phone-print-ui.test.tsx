import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PhonePaperButtons } from './PhonePaperButtons.js';
import { PhonePrinterSetup } from './PhonePrinterSetup.js';
import { PHONE_MODELS } from './phone-printers.js';
import {
  DEFAULT_PRINT_SETTINGS,
  applyReceiptPreset,
  type PrintSettings,
} from './print-settings.js';

const setup = (patch: Partial<PrintSettings> = {}) =>
  renderToStaticMarkup(
    <PhonePrinterSetup
      settings={{ ...DEFAULT_PRINT_SETTINGS, ...patch }}
      onChange={() => undefined}
    />,
  );
const tag = (html: string, testId: string) =>
  new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0];

describe('Print setup on the phone', () => {
  it('starts with no printer: documents show on screen and there is nothing to test', () => {
    const html = setup();
    expect(html).toContain('Not connected: show it on screen');
    expect(tag(html, 'print-test-receipt')).toContain('disabled');
    expect(tag(html, 'print-test-label')).toContain('disabled');
    expect(tag(html, 'print-receipt-printer-address')).toBeUndefined();
  });

  it('keeps the chosen Bluetooth printer in the list before the list is read', () => {
    const saved = 'bluetooth:66:32:0A:B1:C2:D3 Shop printer';
    const html = setup({ receiptPrinter: saved });
    expect(html).toContain(`<option value="${saved}" selected="">Shop printer</option>`);
    expect(html).toContain('<option value="bluetooth" selected="">Bluetooth</option>');
    expect(html).toContain('Find Bluetooth printers');
    expect(tag(html, 'print-test-receipt')).not.toContain('disabled=');
  });

  it('does the same for a printer on a USB cable', () => {
    const saved = 'usb:04b8:0e28 TM-T20III';
    const html = setup({ receiptPrinter: saved });
    expect(html).toContain(`<option value="${saved}" selected="">TM-T20III</option>`);
    expect(html).toContain('<option value="usb" selected="">USB cable</option>');
    expect(html).toContain('Find USB printer');
    expect(tag(html, 'print-test-receipt')).not.toContain('disabled=');
  });

  it('offers five kinds of printer, any other one, and both paper widths', () => {
    const html = setup();
    expect(html).toContain('Which printer do you have?');
    for (const kind of PHONE_MODELS) expect(html).toContain(`>${kind.name}</option>`);
    expect(PHONE_MODELS).toHaveLength(6);
    expect(PHONE_MODELS.at(-1)?.name).toBe('Another printer');
    expect(html).toContain('<option value="80" selected="">80 mm (wide roll)</option>');
    expect(setup({ receiptCols: 32 })).toContain('<option value="58" selected="">');
  });

  it('shows a model that was saved from the long list under its kind', () => {
    const html = setup(applyReceiptPreset(DEFAULT_PRINT_SETTINGS, 'xprinter-xp-q80'));
    expect(html).toContain(
      '<option value="xprinter-xp-80" selected="">Xprinter 80 mm (XP-80, XP-Q80)</option>',
    );
  });

  it('shows the address of a network printer', () => {
    const html = setup({ labelPrinter: 'network:192.168.1.50' });
    expect(tag(html, 'print-label-printer-address')).toContain('value="192.168.1.50"');
    expect(tag(html, 'print-test-label')).not.toContain('disabled=');
    expect(tag(html, 'print-test-receipt')).toContain('disabled');
  });

  it('reminds to choose a label size, or dose labels go on the receipt', () => {
    expect(setup({ labelPrinter: 'network:192.168.1.50' })).toContain('print-label-size-hint');
    expect(setup({ labelPrinter: 'network:192.168.1.50', labelSize: '50x30' })).not.toContain(
      'print-label-size-hint',
    );
    expect(setup()).not.toContain('print-label-size-hint');
  });
});

describe('Print and share buttons', () => {
  it('never offers to share a secret', () => {
    const buttons = (secret: boolean) =>
      renderToStaticMarkup(
        <PhonePaperButtons name="Paper" paper={() => null} testId="paper" secret={secret} />,
      );
    expect(tag(buttons(false), 'paper-share')).toBeDefined();
    expect(tag(buttons(true), 'paper-print')).toBeDefined();
    expect(buttons(true)).not.toContain('Share');
  });
});
