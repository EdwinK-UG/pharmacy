import {
  CODE_PAGES,
  clampCols,
  LABEL_PRESETS,
  RECEIPT_PRESETS,
  UNSUPPORTED_LABEL_LANGUAGES,
  labelPresetById,
  presetLabel,
  receiptPresetById,
} from '@dawa/print';
import { useEffect, useState } from 'react';
import {
  applyLabelPreset,
  applyReceiptPreset,
  sanitizePrintSettings,
  type PrintSettings,
} from './print-settings.js';

const select =
  'ds-input !min-h-9 max-sm:!min-h-11 !text-xs font-normal normal-case tracking-normal';
const label = 'ds-field-label !mb-0 flex flex-col gap-1';

/**
 * Printer model (PRINT1): pick the receipt printer and the label printer from the models sold here
 * and their paper width, code page, cut, cash drawer and label defaults are filled in. Everything
 * stays editable below the picker, and "Test receipt" / "Test label" confirm it on the real printer.
 * Device setting: kept in this browser or app, never in the ledger.
 */
export function PrinterModelSetup({
  settings,
  onChange,
  phone = false,
}: {
  settings: PrintSettings;
  onChange: (next: PrintSettings) => void;
  /** The phone asks for the receipt printer in its own way (PhonePrinterSetup). */
  phone?: boolean;
}) {
  const set = (patch: Partial<PrintSettings>) =>
    onChange(sanitizePrintSettings({ ...settings, ...patch }));
  // The characters-per-line box keeps what is typed until the person leaves it: clamping on every
  // keystroke would turn "4" into 24 before the "8" of "48" could be typed.
  const [colsText, setColsText] = useState(String(settings.receiptCols));
  useEffect(() => setColsText(String(settings.receiptCols)), [settings.receiptCols]);
  const commitCols = () => {
    const n = Number(colsText);
    if (colsText.trim() === '' || !Number.isFinite(n)) setColsText(String(settings.receiptCols));
    else {
      set({ receiptCols: n });
      // Show what was kept: a value outside 24 to 64 is clamped, and the box must say so.
      setColsText(String(clampCols(n)));
    }
  };
  const receipt = receiptPresetById(settings.receiptModel);
  const labelP = labelPresetById(settings.labelModel);

  return (
    <div data-testid="printer-model-setup" className="flex w-full flex-wrap items-end gap-4">
      {!phone && (
        <label className={label}>
          Receipt printer model
          <select
            data-testid="print-receipt-model"
            value={settings.receiptModel}
            onChange={(e) => onChange(applyReceiptPreset(settings, e.target.value))}
            className={select}
          >
            <option value="">Choose a model…</option>
            {RECEIPT_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {presetLabel(p)} ({p.paperMm} mm)
              </option>
            ))}
          </select>
        </label>
      )}
      <label className={label}>
        Characters per line
        <input
          data-testid="print-receipt-cols"
          type="number"
          min={24}
          max={64}
          value={colsText}
          onChange={(e) => {
            setColsText(e.target.value);
            const n = Number(e.target.value);
            if (e.target.value.trim() !== '' && Number.isInteger(n) && n >= 24 && n <= 64) {
              set({ receiptCols: n });
            }
          }}
          onBlur={commitCols}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitCols();
          }}
          className={`${select} !w-24`}
        />
      </label>
      <label className={label}>
        Code page
        <select
          data-testid="print-receipt-codepage"
          value={settings.receiptCodePage}
          onChange={(e) =>
            set({ receiptCodePage: e.target.value as PrintSettings['receiptCodePage'] })
          }
          className={select}
        >
          {CODE_PAGES.map((c) => (
            <option key={c} value={c}>
              {c.toUpperCase()}
            </option>
          ))}
        </select>
      </label>
      <label className={label}>
        At the end of a receipt
        <select
          data-testid="print-receipt-cut"
          value={settings.receiptCut}
          onChange={(e) => set({ receiptCut: e.target.value as PrintSettings['receiptCut'] })}
          className={select}
        >
          <option value="partial">Cut (partial)</option>
          <option value="full">Cut (full)</option>
          <option value="none">No cutter: tear off by hand</option>
        </select>
      </label>
      <label className={label}>
        Cash drawer
        <select
          data-testid="print-cash-drawer"
          value={settings.cashDrawer}
          onChange={(e) => set({ cashDrawer: e.target.value as PrintSettings['cashDrawer'] })}
          className={select}
        >
          <option value="off">None</option>
          <option value="pin2">Open on a cash sale (pin 2, the usual)</option>
          <option value="pin5">Open on a cash sale (pin 5)</option>
        </select>
      </label>
      <label className={`${label} min-w-[16rem] flex-1`}>
        Receipt footer (your own words, optional)
        <input
          data-testid="print-receipt-footer"
          type="text"
          maxLength={120}
          value={settings.receiptFooter}
          onChange={(e) => set({ receiptFooter: e.target.value })}
          placeholder="For example: Open Mon to Sat, 8 am to 8 pm"
          className={select}
        />
      </label>
      {receipt && !phone && (
        <p data-testid="print-receipt-note" className="w-full max-w-2xl text-fg-3">
          {presetLabel(receipt)}: {receipt.note} Confirm with Test receipt.
        </p>
      )}

      <label className={label}>
        Label printer model
        <select
          data-testid="print-label-model"
          value={settings.labelModel}
          onChange={(e) => onChange(applyLabelPreset(settings, e.target.value))}
          className={select}
        >
          <option value="">Choose a model…</option>
          {LABEL_PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {presetLabel(p)}
            </option>
          ))}
          {UNSUPPORTED_LABEL_LANGUAGES.map((l) => (
            <option key={l.id} value={`unsupported:${l.id}`} disabled>
              {l.label}
            </option>
          ))}
        </select>
      </label>
      <label className={label}>
        Label printer resolution
        <select
          data-testid="print-label-dpi"
          value={settings.labelDpi}
          onChange={(e) => set({ labelDpi: e.target.value === '300' ? 300 : 203 })}
          className={select}
        >
          <option value={203}>203 dpi (most printers)</option>
          <option value={300}>300 dpi</option>
        </select>
      </label>
      {labelP && (
        <p data-testid="print-label-note" className="w-full max-w-2xl text-fg-3">
          {presetLabel(labelP)}: {labelP.note} Confirm with Test label.
        </p>
      )}
    </div>
  );
}
