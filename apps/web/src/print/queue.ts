import {
  BackgroundPrintQueue,
  formatScanBookHtml,
  printHtmlInHiddenIframe,
  type BarcodeStickerDoc,
  type HtmlPrintKind,
  type ScanBookEntry,
  type ScanBookOptions,
  BrowserPrintTransport,
  FallbackTransport,
  MockPrinterTransport,
  RawBytesTransport,
  type LabelDocument,
  type LabelSize,
  type PrinterTransport,
  type ReceiptDocument,
  type ReceiptOptions,
} from '@dawa/print';
import {
  clearDirectPrintFallback,
  directPrintingAvailable,
  printRawBytes,
  recordDirectPrintFallback,
} from './desktop-printing.js';
import { loadPrintSettings, type PrintSettings } from './print-settings.js';
import { isAndroidShell } from '../android-shell.js';
import { showPrintOnScreen } from './on-screen.js';
import { createPhonePrintQueue } from './phone-printers.js';

export interface CapturedPrint {
  kind: HtmlPrintKind;
  html: string;
}

declare global {
  interface Window {
    /** E2E only: HTML documents the browser-print fallback would have sent to the printer. */
    __dawaPrinted?: CapturedPrint[];
  }
}

/** localStorage flag set by E2E: render through the HTML fallback and capture it, no dialog. */
export const PRINT_CAPTURE_KEY = 'dawa.print.capture';

function isAutomated(): boolean {
  return typeof navigator !== 'undefined' && navigator.webdriver;
}

function captureRequested(): boolean {
  try {
    return globalThis.localStorage.getItem(PRINT_CAPTURE_KEY) === 'html';
  } catch {
    return false;
  }
}

/**
 * Picks the transport for ONE job from the settings as they are now, so changing the printer in
 * Print setup needs no restart. A named printer (desktop app only) gets raw bytes (ESC/POS for a
 * receipt; TSPL or ESC/POS for labels, per the label printer's language), and the Windows print
 * dialog is the fallback whenever that fails (printer not found, off, not installed). No printer
 * name = the dialog, exactly as before.
 */
export class SettingsRoutedTransport implements PrinterTransport {
  readonly kind = 'settings-routed';

  constructor(
    private readonly dialog: PrinterTransport,
    private readonly settings: () => PrintSettings = loadPrintSettings,
    private readonly write: typeof printRawBytes = printRawBytes,
    private readonly canPrintDirect: () => boolean = directPrintingAvailable,
  ) {}

  printReceipt(doc: ReceiptDocument, opts?: ReceiptOptions): Promise<void> {
    const printer = this.settings().receiptPrinter;
    if (!printer || !this.canPrintDirect()) return this.dialog.printReceipt(doc, opts);
    const direct = new RawBytesTransport((bytes) =>
      this.write(printer, `Receipt ${doc.receiptNumber}`, bytes),
    );
    return this.viaFallback(direct).printReceipt(doc, opts);
  }

  printLabels(docs: readonly LabelDocument[], size: LabelSize): Promise<void> {
    const s = this.settings();
    if (!s.labelPrinter || !this.canPrintDirect()) return this.dialog.printLabels(docs, size);
    const direct = new RawBytesTransport(
      (bytes) => this.write(s.labelPrinter, 'Dispensing labels', bytes),
      { labelLanguage: s.labelLanguage, tspl: { dpi: s.labelDpi } },
    );
    return this.viaFallback(direct).printLabels(docs, size);
  }

  printBarcodeStickers(docs: readonly BarcodeStickerDoc[], size: LabelSize): Promise<void> {
    const s = this.settings();
    if (!s.labelPrinter || !this.canPrintDirect()) {
      return this.dialog.printBarcodeStickers
        ? this.dialog.printBarcodeStickers(docs, size)
        : Promise.reject(new Error('This print path cannot print barcode stickers'));
    }
    const direct = new RawBytesTransport(
      (bytes) => this.write(s.labelPrinter, 'Barcode stickers', bytes),
      { labelLanguage: s.labelLanguage, tspl: { dpi: s.labelDpi } },
    );
    return this.viaFallback(direct).printBarcodeStickers?.(docs, size) ?? Promise.resolve();
  }

  private viaFallback(direct: PrinterTransport): PrinterTransport {
    return new FallbackTransport(
      {
        kind: 'direct',
        printReceipt: async (d, o) => {
          await direct.printReceipt(d, o);
          clearDirectPrintFallback();
        },
        printLabels: async (d, s) => {
          await direct.printLabels(d, s);
          clearDirectPrintFallback();
        },
        printBarcodeStickers: async (d, s) => {
          await direct.printBarcodeStickers?.(d, s);
          clearDirectPrintFallback();
        },
      },
      this.dialog,
      (err, kind) => recordDirectPrintFallback(kind, err),
    );
  }
}

/**
 * Builds this device's print queue. Real use goes through the Windows print dialog (HTML, which
 * also offers Save as PDF) or, where the owner named a printer in Print setup, straight to the
 * printer (raw ESC/POS / TSPL). Under automation (E2E) there is no dialog: either the mock, or,
 * with the capture flag, the real HTML fallback rendered and recorded on `window.__dawaPrinted`.
 */
export function createPrintQueue(): BackgroundPrintQueue {
  if (isAutomated()) {
    if (captureRequested()) {
      return new BackgroundPrintQueue(
        new BrowserPrintTransport((html, kind) => {
          (window.__dawaPrinted ??= []).push({ kind, html });
          return Promise.resolve();
        }),
      );
    }
    return new BackgroundPrintQueue(new MockPrinterTransport());
  }
  // The Android phone app: a Bluetooth or network printer, or the document on screen.
  if (isAndroidShell()) return createPhonePrintQueue();
  return new BackgroundPrintQueue(new SettingsRoutedTransport(new BrowserPrintTransport()));
}

/**
 * Prints the A4 scan book through the browser (the print dialog, which also offers Save as PDF).
 * It is a sheet of paper for the counter, never a label, so it always goes through the browser
 * path, even when a label printer is set up.
 */
export function printScanBook(
  entries: readonly ScanBookEntry[],
  opts: ScanBookOptions,
): Promise<void> {
  const html = formatScanBookHtml(entries, opts);
  if (isAutomated()) {
    (window.__dawaPrinted ??= []).push({ kind: 'scanbook', html });
    return Promise.resolve();
  }
  if (isAndroidShell()) return showPrintOnScreen(html, 'scanbook');
  return printHtmlInHiddenIframe(html);
}
