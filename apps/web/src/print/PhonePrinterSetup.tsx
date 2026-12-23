import { useState } from 'react';
import { sanitizePrintSettings, type PrintSettings } from './print-settings.js';
import {
  isPrinterAddress,
  listBluetoothPrinters,
  parsePhonePrinter,
  phonePrinterName,
  savePhonePrinter,
  sendPhoneTest,
  type PhonePrinter,
} from './phone-printers.js';

const field = 'ds-input !min-h-11 !text-base font-normal normal-case tracking-normal';
const label = 'ds-field-label !mb-0 flex flex-col gap-1';
const button = 'min-h-11 rounded border border-slate-300 px-3 py-1 font-medium disabled:opacity-40';

/** One printer: none, a paired Bluetooth printer, or a network printer by its address. */
function PrinterPicker({
  title,
  testId,
  saved,
  paired,
  onPick,
}: {
  title: string;
  testId: string;
  saved: string;
  paired: readonly PhonePrinter[];
  onPick: (saved: string) => void;
}) {
  const printer = parsePhonePrinter(saved);
  const [address, setAddress] = useState<string | null>(
    printer?.kind === 'network' ? printer.address : null,
  );
  const options = paired.map((p) => ({ value: savePhonePrinter(p), name: phonePrinterName(p) }));
  // The chosen printer stays listed under its saved name, also before the list is read.
  if (printer?.kind === 'bluetooth') {
    const known = paired.some((p) => p.address === printer.address);
    if (!known) options.unshift({ value: saved, name: phonePrinterName(printer) });
  }
  const chosen =
    address !== null
      ? 'network'
      : printer?.kind === 'bluetooth'
        ? (options.find((o) => parsePhonePrinter(o.value)?.address === printer.address)?.value ??
          saved)
        : '';
  return (
    <>
      <label className={label}>
        {title}
        <select
          data-testid={testId}
          value={chosen}
          onChange={(e) => {
            const network = e.target.value === 'network';
            setAddress(network ? '' : null);
            onPick(network ? '' : e.target.value);
          }}
          className={field}
        >
          <option value="">None: show it on screen</option>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.name}
            </option>
          ))}
          <option value="network">Network printer (Wi-Fi or cable)</option>
        </select>
      </label>
      {address !== null && (
        <label className={label}>
          Printer address
          <input
            data-testid={`${testId}-address`}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            maxLength={15}
            placeholder="192.168.1.50"
            value={address}
            aria-invalid={address !== '' && !isPrinterAddress(address)}
            onChange={(e) => {
              const next = e.target.value.trim();
              setAddress(next);
              onPick(
                isPrinterAddress(next) ? savePhonePrinter({ kind: 'network', address: next }) : '',
              );
            }}
            className={field}
          />
        </label>
      )}
    </>
  );
}

/**
 * Print setup in the Android phone app: which printer takes receipts and which takes labels. Only
 * printers already paired in the phone's Bluetooth settings are listed, and only when asked, because
 * that is when Android asks for the "Nearby devices" permission.
 */
export function PhonePrinterSetup({
  settings,
  onChange,
}: {
  settings: PrintSettings;
  onChange: (next: PrintSettings) => void;
}) {
  const [paired, setPaired] = useState<readonly PhonePrinter[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const set = (patch: Partial<PrintSettings>) =>
    onChange(sanitizePrintSettings({ ...settings, ...patch }));
  const run = async (work: () => Promise<{ ok: boolean; text: string }>) => {
    setBusy(true);
    setMessage(null);
    try {
      setMessage(await work());
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };
  const find = () =>
    run(async () => {
      const list = await listBluetoothPrinters();
      setPaired(list.printers);
      return list.problem
        ? { ok: false, text: list.problem }
        : { ok: true, text: 'Now choose your printer in the list.' };
    });
  const test = (which: 'receipt' | 'label') =>
    run(async () => {
      await sendPhoneTest(which, settings);
      return { ok: true, text: `Sent a test ${which}. Check the paper.` };
    });

  return (
    <div data-testid="phone-print-setup" className="flex w-full flex-wrap items-end gap-4">
      <button
        type="button"
        data-testid="print-find-bluetooth"
        disabled={busy}
        onClick={() => void find()}
        className={button}
      >
        Find Bluetooth printers
      </button>
      <PrinterPicker
        title="Receipt printer"
        testId="print-receipt-printer"
        saved={settings.receiptPrinter}
        paired={paired}
        onPick={(receiptPrinter) => set({ receiptPrinter })}
      />
      <button
        type="button"
        data-testid="print-test-receipt"
        disabled={busy || !parsePhonePrinter(settings.receiptPrinter)}
        onClick={() => void test('receipt')}
        className={button}
      >
        Test receipt
      </button>
      <PrinterPicker
        title="Label printer"
        testId="print-label-printer"
        saved={settings.labelPrinter}
        paired={paired}
        onPick={(labelPrinter) => set({ labelPrinter })}
      />
      <label className={label}>
        Label printer speaks
        <select
          data-testid="print-label-language"
          value={settings.labelLanguage}
          onChange={(e) => set({ labelLanguage: e.target.value === 'escpos' ? 'escpos' : 'tspl' })}
          className={field}
        >
          <option value="tspl">TSPL (Xprinter XP-365B, TSC, most label printers)</option>
          <option value="escpos">ESC/POS</option>
        </select>
      </label>
      <button
        type="button"
        data-testid="print-test-label"
        disabled={busy || !parsePhonePrinter(settings.labelPrinter)}
        onClick={() => void test('label')}
        className={button}
      >
        Test label
      </button>
      {settings.labelSize === 'off' && parsePhonePrinter(settings.labelPrinter) && (
        <p data-testid="print-label-size-hint" className="w-full text-fg-3">
          To print dose labels, also choose the label size at the top. Now they print on the
          receipt.
        </p>
      )}
      {(busy || message) && (
        <p
          role={message && !message.ok ? 'alert' : 'status'}
          data-testid="print-test-result"
          className={`w-full ${message && !message.ok ? 'text-red-700' : 'text-teal-800'}`}
        >
          {message?.text ?? 'Working…'}
        </p>
      )}
    </div>
  );
}
