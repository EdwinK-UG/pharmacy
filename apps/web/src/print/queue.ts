import { BackgroundPrintQueue, BrowserPrintTransport, MockPrinterTransport } from '@dawa/print';

export interface CapturedPrint {
  kind: 'receipt' | 'label';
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
 * Builds this device's print queue. Real use goes through the browser print dialog (HTML, which
 * also offers Save as PDF); the ESC/POS formatters feed a raw-bytes transport once a device
 * writer is wired at the pilot. Under automation (E2E) there is no dialog: either the mock, or,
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
  return new BackgroundPrintQueue(new BrowserPrintTransport());
}
