import { receiptPresetById } from '@dawa/print';
import { useState } from 'react';
import {
  applyPaperWidth,
  applyReceiptPreset,
  paperWidth,
  sanitizePrintSettings,
  type PrintSettings,
} from './print-settings.js';
import {
  PHONE_MODELS,
  isPrinterAddress,
  listBluetoothPrinters,
  listUsbPrinters,
  parsePhonePrinter,
  phonePrinterName,
  samePhonePrinter,
  savePhonePrinter,
  sendPhoneTest,
  type PhonePrinter,
} from './phone-printers.js';

const field = 'ds-input !min-h-11 !text-base font-normal normal-case tracking-normal max-w-full';
const label = 'ds-field-label !mb-0 flex w-full flex-col gap-1 sm:w-auto';
const group = 'flex w-full flex-wrap items-end gap-4';
const button = 'min-h-11 rounded border border-slate-300 px-3 py-1 font-medium disabled:opacity-40';

/** The kinds of connection where the printer is chosen from a list. */
type Listed = Exclude<PhonePrinter['kind'], 'network'>;

/** How one printer is connected, and which one it is: from a list, or by its address. */
function ConnectionPicker({
  testId,
  saved,
  found,
  busy,
  onFind,
  onPick,
}: {
  testId: string;
  saved: string;
  found: readonly PhonePrinter[];
  busy: boolean;
  onFind: (kind: Listed) => void;
  onPick: (saved: string) => void;
}) {
  const printer = parsePhonePrinter(saved);
  const [by, setBy] = useState<PhonePrinter['kind'] | ''>(printer?.kind ?? '');
  const [address, setAddress] = useState(printer?.kind === 'network' ? printer.address : '');
  const options = found.filter((p) => p.kind === by);
  // The chosen printer stays listed under its saved name, also before the list is read.
  const known = options.find((p) => samePhonePrinter(p, printer));
  if (printer && printer.kind !== 'network' && printer.kind === by && !known)
    options.unshift(printer);
  return (
    <>
      <label className={label}>
        How is it connected?
        <select
          data-testid={`${testId}-by`}
          value={by}
          onChange={(e) => {
            setBy(e.target.value as PhonePrinter['kind'] | '');
            setAddress('');
            onPick('');
          }}
          className={field}
        >
          <option value="">Not connected: show it on screen</option>
          <option value="bluetooth">Bluetooth</option>
          <option value="network">Wi-Fi or network cable</option>
          <option value="usb">USB cable</option>
        </select>
      </label>
      {(by === 'bluetooth' || by === 'usb') && (
        <>
          <button
            type="button"
            data-testid={`${testId}-find`}
            disabled={busy}
            onClick={() => onFind(by)}
            className={button}
          >
            {by === 'usb' ? 'Find USB printer' : 'Find Bluetooth printers'}
          </button>
          <label className={label}>
            Printer
            <select
              data-testid={testId}
              value={printer?.kind === by ? savePhonePrinter(known ?? printer) : ''}
              onChange={(e) => onPick(e.target.value)}
              className={field}
            >
              <option value="">Choose your printer…</option>
              {options.map((p) => (
                <option key={savePhonePrinter(p)} value={savePhonePrinter(p)}>
                  {phonePrinterName(p)}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {by === 'network' && (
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
          <span className="font-normal normal-case tracking-normal text-fg-3">
            Turn the printer off, hold its FEED button and turn it on. Its test page usually shows
            the IP address.
          </span>
        </label>
      )}
    </>
  );
}

/**
 * Print setup in the Android phone app: which receipt printer, how wide its paper is and how it is
 * connected; then the same connection choice for a label printer. Bluetooth lists only printers
 * already paired in the phone's settings, and only when asked, because that is when Android asks for
 * the "Nearby devices" permission.
 */
export function PhonePrinterSetup({
  settings,
  onChange,
}: {
  settings: PrintSettings;
  onChange: (next: PrintSettings) => void;
}) {
  const [found, setFound] = useState<readonly PhonePrinter[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  /** The words appear under the printer they are about. */
  const [about, setAbout] = useState<'receipt' | 'label'>('receipt');
  const set = (patch: Partial<PrintSettings>) =>
    onChange(sanitizePrintSettings({ ...settings, ...patch }));
  const run = async (
    which: 'receipt' | 'label',
    work: () => Promise<{ ok: boolean; text: string }>,
  ) => {
    setAbout(which);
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
  const find = (which: 'receipt' | 'label', kind: Listed) =>
    run(which, async () => {
      const list = await (kind === 'usb' ? listUsbPrinters() : listBluetoothPrinters());
      setFound((old) => [...old.filter((p) => p.kind !== kind), ...list.printers]);
      if (list.problem) return { ok: false, text: list.problem };
      // Only printers are listed for USB, so a single one is the right one.
      const [only, second] = list.printers;
      if (kind === 'usb' && only && !second) {
        const [own, other, job] =
          which === 'receipt'
            ? [settings.receiptPrinter, settings.labelPrinter, 'labels']
            : [settings.labelPrinter, settings.receiptPrinter, 'receipts'];
        // One printer for both is a choice the person makes in the list.
        const taken = samePhonePrinter(only, parsePhonePrinter(other));
        if (taken && !samePhonePrinter(only, parsePhonePrinter(own)))
          return {
            ok: false,
            text: `Found only ${phonePrinterName(only)}, which already prints your ${job}. Plug in the other printer, or choose this one in the list if it does both.`,
          };
        (which === 'receipt' ? pickReceipt : pickLabel)(savePhonePrinter(only));
        return { ok: true, text: `Found ${phonePrinterName(only)}. Now print a test.` };
      }
      return { ok: true, text: 'Now choose your printer in the list.' };
    });
  const test = (which: 'receipt' | 'label') =>
    run(which, async () => {
      await sendPhoneTest(which, settings);
      return { ok: true, text: `Sent a test ${which}. Check the paper.` };
    });
  // What was said about the printer before does not hold for the next one.
  const pickReceipt = (receiptPrinter: string) => {
    setMessage(null);
    set({ receiptPrinter });
  };
  const pickLabel = (labelPrinter: string) => {
    setMessage(null);
    set({ labelPrinter });
  };
  const kind = PHONE_MODELS.find((m) => m.ids.includes(settings.receiptModel));
  const model = receiptPresetById(settings.receiptModel);
  const result = (busy || message) && (
    <p
      role={message && !message.ok ? 'alert' : 'status'}
      data-testid="print-test-result"
      className={`w-full ${message && !message.ok ? 'text-red-700' : 'text-teal-800'}`}
    >
      {message?.text ?? 'Working…'}
    </p>
  );

  return (
    <div data-testid="phone-print-setup" className="flex w-full flex-col gap-4">
      <div role="group" aria-labelledby="phone-receipt-printer" className={group}>
        <h3 id="phone-receipt-printer" className="w-full text-base font-semibold">
          Receipt printer
        </h3>
        <label className={label}>
          Which printer do you have?
          <select
            data-testid="print-receipt-model"
            value={kind?.ids[0] ?? ''}
            onChange={(e) => {
              // Any other printer keeps the paper that was chosen.
              const narrow = e.target.value === 'generic-80' && paperWidth(settings) === 58;
              onChange(applyReceiptPreset(settings, narrow ? 'generic-58' : e.target.value));
            }}
            className={field}
          >
            <option value="" disabled>
              Choose your printer…
            </option>
            {PHONE_MODELS.map((m) => (
              <option key={m.ids[0]} value={m.ids[0]}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        <label className={label}>
          Paper width
          <select
            data-testid="print-paper-width"
            value={paperWidth(settings)}
            onChange={(e) => onChange(applyPaperWidth(settings, e.target.value === '58' ? 58 : 80))}
            className={field}
          >
            <option value={58}>58 mm (narrow roll)</option>
            <option value={80}>80 mm (wide roll)</option>
          </select>
        </label>
        {model && (
          <p data-testid="print-receipt-note" className="w-full max-w-2xl text-fg-3">
            {model.note} Confirm with Test receipt.
          </p>
        )}
        <ConnectionPicker
          testId="print-receipt-printer"
          saved={settings.receiptPrinter}
          found={found}
          busy={busy}
          onFind={(by) => void find('receipt', by)}
          onPick={pickReceipt}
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
        {about === 'receipt' && result}
      </div>

      <div role="group" aria-labelledby="phone-label-printer" className={group}>
        <h3 id="phone-label-printer" className="w-full text-base font-semibold">
          Label printer, if you have one
        </h3>
        <ConnectionPicker
          testId="print-label-printer"
          saved={settings.labelPrinter}
          found={found}
          busy={busy}
          onFind={(by) => void find('label', by)}
          onPick={pickLabel}
        />
        <label className={label}>
          Label printer speaks
          <select
            data-testid="print-label-language"
            value={settings.labelLanguage}
            onChange={(e) =>
              set({ labelLanguage: e.target.value === 'escpos' ? 'escpos' : 'tspl' })
            }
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
        {about === 'label' && result}
        {settings.labelSize === 'off' && parsePhonePrinter(settings.labelPrinter) && (
          <p data-testid="print-label-size-hint" className="w-full text-fg-3">
            To print dose labels, also choose the size under “Label printer on this device”. Now
            they print on the receipt.
          </p>
        )}
      </div>
    </div>
  );
}
