import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  directPrintingAvailable,
  getDirectPrintFallback,
  listInstalledPrinters,
  printRawBytes,
  subscribeDirectPrintFallback,
} from './desktop-printing.js';
import { sanitizePrintSettings, type PrintSettings } from './print-settings.js';
import { testLabelBytes, testReceiptBytes } from './test-prints.js';

const select = 'rounded border border-slate-300 px-2 py-1 font-normal';

/**
 * Print setup, desktop app only: pick the receipt and label printers by their Windows name to
 * print straight to them (no dialog). Leave a printer on "print dialog" to keep the Windows
 * dialog. The dialog is also the fallback whenever a named printer cannot be reached.
 */
export function DirectPrintSetup({
  settings,
  onChange,
}: {
  settings: PrintSettings;
  onChange: (next: PrintSettings) => void;
}) {
  const available = directPrintingAvailable();
  const [printers, setPrinters] = useState<string[]>([]);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const fallback = useSyncExternalStore(subscribeDirectPrintFallback, getDirectPrintFallback);

  useEffect(() => {
    if (!available) return;
    void listInstalledPrinters().then(setPrinters);
  }, [available]);

  if (!available) {
    return (
      <p data-testid="direct-print-unavailable" className="max-w-md text-slate-500">
        Printing straight to a receipt or label printer (no Windows dialog) is available in the
        desktop app. Here the browser&rsquo;s print dialog is used.
      </p>
    );
  }

  const options = (current: string): string[] =>
    current && !printers.includes(current) ? [current, ...printers] : printers;
  const test = async (which: 'receipt' | 'label') => {
    setMessage(null);
    const printer = which === 'receipt' ? settings.receiptPrinter : settings.labelPrinter;
    try {
      await printRawBytes(
        printer,
        `DawaTill test ${which}`,
        which === 'receipt' ? testReceiptBytes(settings) : testLabelBytes(settings),
      );
      setMessage({ ok: true, text: `Sent a test ${which} to ${printer}.` });
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };
  const set = (patch: Partial<PrintSettings>) =>
    onChange(sanitizePrintSettings({ ...settings, ...patch }));

  return (
    <div data-testid="direct-print-setup" className="flex w-full flex-wrap items-end gap-4">
      <label className="flex flex-col gap-1 font-semibold text-slate-700">
        Receipt printer (direct)
        <select
          data-testid="print-receipt-printer"
          value={settings.receiptPrinter}
          onChange={(e) => set({ receiptPrinter: e.target.value })}
          className={select}
        >
          <option value="">Use the Windows print dialog</option>
          {options(settings.receiptPrinter).map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        data-testid="print-test-receipt"
        disabled={settings.receiptPrinter === ''}
        onClick={() => void test('receipt')}
        className="rounded border border-slate-300 px-2 py-1 font-medium disabled:opacity-40"
      >
        Test receipt
      </button>
      <label className="flex flex-col gap-1 font-semibold text-slate-700">
        Label printer (direct)
        <select
          data-testid="print-label-printer"
          value={settings.labelPrinter}
          onChange={(e) => set({ labelPrinter: e.target.value })}
          className={select}
        >
          <option value="">Use the Windows print dialog</option>
          {options(settings.labelPrinter).map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1 font-semibold text-slate-700">
        Label printer speaks
        <select
          data-testid="print-label-language"
          value={settings.labelLanguage}
          onChange={(e) => set({ labelLanguage: e.target.value === 'escpos' ? 'escpos' : 'tspl' })}
          className={select}
        >
          <option value="tspl">TSPL (Xprinter XP-365B, TSC, most label printers)</option>
          <option value="escpos">ESC/POS</option>
        </select>
      </label>
      <button
        type="button"
        data-testid="print-test-label"
        disabled={settings.labelPrinter === ''}
        onClick={() => void test('label')}
        className="rounded border border-slate-300 px-2 py-1 font-medium disabled:opacity-40"
      >
        Test label
      </button>
      {message && (
        <p
          role={message.ok ? 'status' : 'alert'}
          data-testid="print-test-result"
          className={`w-full ${message.ok ? 'text-teal-800' : 'text-red-700'}`}
        >
          {message.text}
        </p>
      )}
      {fallback && (
        <p
          role="alert"
          data-testid="print-fallback-note"
          className="w-full rounded bg-amber-50 px-2 py-1 text-amber-900"
        >
          The last {fallback.kind} could not go straight to the printer ({fallback.message}), so it
          was sent to the Windows print dialog instead. Check the printer is on and installed.
        </p>
      )}
    </div>
  );
}
