import {
  formatBarcodeStickersHtml,
  formatEscPosBarcodeStickers,
  formatTsplBarcodeStickers,
  type BarcodeStickerDoc,
} from './barcode.js';
import {
  formatEscPosLabels,
  formatLabelsHtml,
  type LabelDocument,
  type LabelSize,
} from './label.js';
import {
  formatEscPosReceipt,
  formatReceiptHtml,
  type ReceiptDocument,
  type ReceiptOptions,
} from './receipt.js';
import { formatTsplLabels, type TsplOptions } from './tspl.js';

/**
 * Where a print job goes. Implementations: in-memory (tests, no printer), the browser print
 * dialog (HTML), and raw ESC/POS bytes handed to a device writer (Tauri, WebUSB, WebSerial).
 */
export interface PrinterTransport {
  readonly kind: string;
  printReceipt(doc: ReceiptDocument, opts?: ReceiptOptions): Promise<void>;
  printLabels(docs: readonly LabelDocument[], size: LabelSize): Promise<void>;
  /** Shelf and pack stickers carrying an in-store barcode (P1). Optional: the queue reports a path without it. */
  printBarcodeStickers?(docs: readonly BarcodeStickerDoc[], size: LabelSize): Promise<void>;
}

/** In-memory transport for unit tests, headless E2E, and "no physical printer" mode. */
export class MockPrinterTransport implements PrinterTransport {
  readonly kind = 'mock';
  readonly printed: Array<{
    doc: ReceiptDocument;
    options: ReceiptOptions;
    escPosBytes: Uint8Array;
  }> = [];
  readonly labels: Array<{
    docs: readonly LabelDocument[];
    size: LabelSize;
    escPosBytes: Uint8Array;
  }> = [];

  readonly stickers: Array<{
    docs: readonly BarcodeStickerDoc[];
    size: LabelSize;
    bytes: Uint8Array;
  }> = [];

  printBarcodeStickers(docs: readonly BarcodeStickerDoc[], size: LabelSize): Promise<void> {
    this.stickers.push({ docs, size, bytes: formatEscPosBarcodeStickers(docs, size) });
    return Promise.resolve();
  }

  printReceipt(doc: ReceiptDocument, opts: ReceiptOptions = {}): Promise<void> {
    this.printed.push({ doc, options: opts, escPosBytes: formatEscPosReceipt(doc, opts) });
    return Promise.resolve();
  }

  printLabels(docs: readonly LabelDocument[], size: LabelSize): Promise<void> {
    this.labels.push({ docs, size, escPosBytes: formatEscPosLabels(docs, size) });
    return Promise.resolve();
  }
}

/**
 * Raw ESC/POS: builds the bytes and hands them to `write`. The writer is the only
 * platform-specific part (a Tauri command, WebUSB `transferOut`, WebSerial `write`), so the
 * formatting is tested here and the pilot only has to wire the writer to the real device.
 */
export interface RawBytesOptions {
  /**
   * The command language of the LABEL printer: `escpos` for printers that take ESC/POS labels,
   * `tspl` for label printers such as the Xprinter XP-365B. Receipts are always ESC/POS.
   */
  labelLanguage?: 'escpos' | 'tspl';
  tspl?: TsplOptions;
  /** Defaults for every receipt of this printer (columns, code page, cut, cash drawer, footer). */
  receipt?: ReceiptOptions;
}

export class RawBytesTransport implements PrinterTransport {
  readonly kind = 'raw-escpos';

  constructor(
    private readonly write: (bytes: Uint8Array, target: 'receipt' | 'label') => Promise<void>,
    private readonly options: RawBytesOptions = {},
  ) {}

  printReceipt(doc: ReceiptDocument, opts: ReceiptOptions = {}): Promise<void> {
    return this.write(formatEscPosReceipt(doc, { ...this.options.receipt, ...opts }), 'receipt');
  }

  printLabels(docs: readonly LabelDocument[], size: LabelSize): Promise<void> {
    return this.write(
      this.options.labelLanguage === 'tspl'
        ? formatTsplLabels(docs, size, this.options.tspl)
        : formatEscPosLabels(docs, size),
      'label',
    );
  }

  printBarcodeStickers(docs: readonly BarcodeStickerDoc[], size: LabelSize): Promise<void> {
    return this.write(
      this.options.labelLanguage === 'tspl'
        ? formatTsplBarcodeStickers(docs, size, this.options.tspl)
        : formatEscPosBarcodeStickers(docs, size),
      'label',
    );
  }
}

/**
 * Tries `primary` (direct printing) and, when it throws (printer not found, off, not installed),
 * prints the same document through `fallback` (the browser print dialog). `onFallback` tells the
 * screen why, so the first failure is not silent.
 */
export class FallbackTransport implements PrinterTransport {
  readonly kind = 'fallback';

  constructor(
    private readonly primary: PrinterTransport,
    private readonly fallback: PrinterTransport,
    private readonly onFallback: (error: unknown, kind: 'receipt' | 'label') => void = () =>
      undefined,
  ) {}

  async printReceipt(doc: ReceiptDocument, opts?: ReceiptOptions): Promise<void> {
    try {
      await this.primary.printReceipt(doc, opts);
    } catch (err) {
      this.onFallback(err, 'receipt');
      await this.fallback.printReceipt(doc, opts);
    }
  }

  async printLabels(docs: readonly LabelDocument[], size: LabelSize): Promise<void> {
    try {
      await this.primary.printLabels(docs, size);
    } catch (err) {
      this.onFallback(err, 'label');
      await this.fallback.printLabels(docs, size);
    }
  }

  async printBarcodeStickers(docs: readonly BarcodeStickerDoc[], size: LabelSize): Promise<void> {
    try {
      if (!this.primary.printBarcodeStickers) throw new Error('No direct sticker printing');
      await this.primary.printBarcodeStickers(docs, size);
    } catch (err) {
      this.onFallback(err, 'label');
      if (!this.fallback.printBarcodeStickers) throw err;
      await this.fallback.printBarcodeStickers(docs, size);
    }
  }
}

/** Uses one transport for receipts and another for labels (two printers, two paths). */
export class RoutingPrinterTransport implements PrinterTransport {
  readonly kind = 'routing';

  constructor(
    private readonly receipts: PrinterTransport,
    private readonly labels: PrinterTransport,
  ) {}

  printReceipt(doc: ReceiptDocument, opts?: ReceiptOptions): Promise<void> {
    return this.receipts.printReceipt(doc, opts);
  }

  printLabels(docs: readonly LabelDocument[], size: LabelSize): Promise<void> {
    return this.labels.printLabels(docs, size);
  }

  printBarcodeStickers(docs: readonly BarcodeStickerDoc[], size: LabelSize): Promise<void> {
    if (!this.labels.printBarcodeStickers)
      return Promise.reject(new Error('This printer path cannot print stickers'));
    return this.labels.printBarcodeStickers(docs, size);
  }
}

interface MinimalIframe {
  style: Record<string, string>;
  contentWindow: {
    document: { open(): void; write(html: string): void; close(): void };
    focus(): void;
    print(): void;
  } | null;
  remove(): void;
}

interface MinimalDocument {
  createElement(tag: string): MinimalIframe;
  body: { appendChild(el: MinimalIframe): void };
}

/** Prints an HTML document through a hidden iframe so the POS tab never navigates away. */
export function printHtmlInHiddenIframe(html: string): Promise<void> {
  const g = globalThis as unknown as { document?: MinimalDocument };
  if (!g.document) return Promise.resolve();
  const iframe = g.document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  g.document.body.appendChild(iframe);
  try {
    const win = iframe.contentWindow;
    if (!win) return Promise.resolve();
    win.document.open();
    win.document.write(html);
    win.document.close();
    win.focus();
    win.print();
  } finally {
    setTimeout(() => iframe.remove(), 1000);
  }
  return Promise.resolve();
}

export type HtmlPrintKind = 'receipt' | 'label' | 'sticker' | 'scanbook';

/**
 * Browser-print fallback: renders the same lines as the ESC/POS output to HTML and prints it
 * (the print dialog also offers "Save as PDF"). `printHtml` is injectable so tests and E2E can
 * capture the document instead of opening a dialog.
 */
export class BrowserPrintTransport implements PrinterTransport {
  readonly kind = 'browser-print';

  constructor(
    private readonly printHtml: (html: string, kind: HtmlPrintKind) => Promise<void> = (html) =>
      printHtmlInHiddenIframe(html),
  ) {}

  printReceipt(doc: ReceiptDocument, opts: ReceiptOptions = {}): Promise<void> {
    return this.printHtml(formatReceiptHtml(doc, opts), 'receipt');
  }

  printLabels(docs: readonly LabelDocument[], size: LabelSize): Promise<void> {
    return this.printHtml(formatLabelsHtml(docs, size), 'label');
  }

  printBarcodeStickers(docs: readonly BarcodeStickerDoc[], size: LabelSize): Promise<void> {
    return this.printHtml(formatBarcodeStickersHtml(docs, size), 'sticker');
  }
}
