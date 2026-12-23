import {
  BackgroundPrintQueue,
  BrowserPrintTransport,
  RawBytesTransport,
  type BarcodeStickerDoc,
  type HtmlPrintKind,
  type LabelDocument,
  type LabelSize,
  type PrinterTransport,
  type PrintJobStatus,
  type ReceiptDocument,
  type ReceiptOptions,
} from '@dawa/print';
import { getTauriInvoke } from '../db/client.js';
import { showPrintOnScreen } from './on-screen.js';
import { loadPrintSettings, type PrintSettings } from './print-settings.js';
import { testLabelBytes, testReceiptBytes } from './test-prints.js';

/**
 * Printing in the Android phone app: the same bytes as on the desktop (ESC/POS and TSPL), sent to a
 * paired Bluetooth printer or to a network printer on port 9100 (src-tauri/src/phone_print.rs).
 *
 * The shell sends a job once and says how it ended. A job that did not finish is never sent again by
 * itself: the document shows on screen with the reason, and printing it again is the person's choice
 * (Reprint, which is written down and never opens the drawer).
 */

export type PhonePrinter =
  | { kind: 'bluetooth'; address: string; name: string }
  | { kind: 'network'; address: string };

/** An address on the pharmacy's own network, as the shell accepts it (phone_print.rs). */
export function isPrinterAddress(text: string): boolean {
  const parts = text.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) < 256))
    return false;
  const [a, b] = parts.map(Number) as [number, number, number, number];
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

/**
 * The phone's printers use the same two settings as the desktop's Windows printer names, so a
 * printer stays a setting of this device. Anything else in there counts as no printer.
 */
export function parsePhonePrinter(saved: string): PhonePrinter | null {
  const paired = /^bluetooth:((?:[0-9A-F]{2}:){5}[0-9A-F]{2})(?: (.*))?$/i.exec(saved);
  if (paired?.[1]) {
    const address = paired[1].toUpperCase();
    return { kind: 'bluetooth', address, name: paired[2] ?? address };
  }
  const address = saved.startsWith('network:') ? saved.slice('network:'.length) : '';
  return isPrinterAddress(address) ? { kind: 'network', address } : null;
}

export function savePhonePrinter(printer: PhonePrinter): string {
  return printer.kind === 'bluetooth'
    ? `bluetooth:${printer.address.toUpperCase()} ${printer.name}`
    : `network:${printer.address}`;
}

export function phonePrinterName(printer: PhonePrinter): string {
  return printer.kind === 'bluetooth' ? printer.name : printer.address;
}

/** The fixed words the shell answers with (phone_print.rs, BluetoothPrinters.kt). */
const REASONS: Record<string, string> = {
  permission: 'Allow “Nearby devices” for this app in the phone’s settings, then try again.',
  noBluetooth: 'This phone has no Bluetooth.',
  bluetoothOff: 'Bluetooth is off. Turn it on, then try again.',
  notPaired:
    'The printer is not paired with this phone any more. Pair it in the phone’s Bluetooth settings, then choose it again in Print setup.',
  unreachable:
    'The printer did not answer. Check that it is on and near, or on the same Wi-Fi as this phone.',
  busy: 'The printer is still busy with another job. Try again in a moment.',
  address: 'Check the printer’s address in Print setup.',
};

export function phonePrintProblem(outcome: string, reason: string | null | undefined): string {
  if (outcome === 'notSent')
    return `Nothing was printed. ${REASONS[reason ?? ''] ?? 'Check the printer, then try again.'}`;
  return 'The printer stopped part way, so some of it may be printed. Check the paper before you print again.';
}

interface PairedList {
  printers: PhonePrinter[];
  /** Why there is no list, in words for the screen. */
  problem: string | null;
}

/** The devices paired with this phone. Asks for Android's permission, so call it from Print setup only. */
export async function listBluetoothPrinters(): Promise<PairedList> {
  const invoke = getTauriInvoke();
  if (!invoke) return { printers: [], problem: REASONS['noBluetooth'] ?? null };
  const answer = await invoke<{
    printers?: { name: string; address: string }[];
    reason?: string;
  }>('phone_bluetooth_printers');
  if (!answer.printers)
    return {
      printers: [],
      problem: REASONS[answer.reason ?? ''] ?? 'Could not list the paired printers.',
    };
  return {
    printers: answer.printers.map((p) => ({ kind: 'bluetooth', ...p })),
    problem:
      answer.printers.length > 0
        ? null
        : 'No paired printers. Pair the printer in the phone’s Bluetooth settings first, then come back.',
  };
}

/** Sends one job. Resolves only when all of it was sent; otherwise the error says what is known. */
export async function sendToPhonePrinter(printer: PhonePrinter, bytes: Uint8Array): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) throw new Error(phonePrintProblem('notSent', null));
  let report: { outcome: string; reason?: string | null };
  try {
    report = await invoke('phone_print', {
      printer: { kind: printer.kind, address: printer.address },
      bytes: Array.from(bytes),
    });
  } catch (err) {
    // The shell refused the job before it touched a printer.
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`Nothing was printed. ${why}`, { cause: err });
  }
  if (report.outcome !== 'sent') throw new Error(phonePrintProblem(report.outcome, report.reason));
}

/** A test print from Print setup. It never opens the cash drawer (ADR-034). */
export function sendPhoneTest(
  which: 'receipt' | 'label',
  settings: PrintSettings,
  send: typeof sendToPhonePrinter = sendToPhonePrinter,
): Promise<void> {
  const printer = parsePhonePrinter(
    which === 'receipt' ? settings.receiptPrinter : settings.labelPrinter,
  );
  if (!printer) return Promise.reject(new Error('Choose a printer first.'));
  return send(
    printer,
    which === 'receipt'
      ? testReceiptBytes({ ...settings, cashDrawer: 'off' })
      : testLabelBytes(settings),
  );
}

type ShowOnScreen = (html: string, kind: HtmlPrintKind, problem?: string) => Promise<void>;

/**
 * Picks the printer for ONE job from the settings as they are now. No printer chosen: the document
 * shows on screen, as before. A printer that fails: the document shows on screen with the reason,
 * and the job still counts as failed, because nothing on screen is a print.
 */
export class PhonePrintTransport implements PrinterTransport {
  readonly kind = 'phone';

  constructor(
    /** Tells the queue's status line whether this job goes to the screen or to a printer. */
    private readonly onScreen: (shown: boolean) => void = () => undefined,
    private readonly settings: () => PrintSettings = loadPrintSettings,
    private readonly send: typeof sendToPhonePrinter = sendToPhonePrinter,
    private readonly show: ShowOnScreen = showPrintOnScreen,
  ) {}

  printReceipt(doc: ReceiptDocument, opts?: ReceiptOptions): Promise<void> {
    return this.print(this.settings().receiptPrinter, (t) => t.printReceipt(doc, opts));
  }

  printLabels(docs: readonly LabelDocument[], size: LabelSize): Promise<void> {
    return this.print(this.settings().labelPrinter, (t) => t.printLabels(docs, size));
  }

  printBarcodeStickers(docs: readonly BarcodeStickerDoc[], size: LabelSize): Promise<void> {
    return this.print(this.settings().labelPrinter, (t) => t.printBarcodeStickers(docs, size));
  }

  private async print(
    saved: string,
    job: (to: RawBytesTransport | BrowserPrintTransport) => Promise<void>,
  ): Promise<void> {
    const screen = (problem?: string) =>
      new BrowserPrintTransport((html, kind) => this.show(html, kind, problem));
    const printer = parsePhonePrinter(saved);
    this.onScreen(!printer);
    if (!printer) return job(screen());
    const s = this.settings();
    try {
      await job(
        new RawBytesTransport((bytes) => this.send(printer, bytes), {
          labelLanguage: s.labelLanguage,
          tspl: { dpi: s.labelDpi },
        }),
      );
    } catch (err) {
      const problem = err instanceof Error ? err.message : String(err);
      // Locked or signed out meanwhile: no document on screen, the job is still marked failed.
      await job(screen(problem)).catch(() => undefined);
      throw err;
    }
  }
}

/**
 * Longer than the longest job the shell allows (phone_print.rs `whole_job`, BluetoothPrinters.kt
 * `WHOLE_JOB_MS`, plus their other waits). So the queue never calls a job failed, and offers it
 * again, while the printer is still working on it. A printer that stops is noticed in 15 seconds.
 */
export const PHONE_JOB_MS = 15 * 60_000;

export function createPhonePrintQueue(): BackgroundPrintQueue {
  const queue: BackgroundPrintQueue = new BackgroundPrintQueue(
    new PhonePrintTransport((shown) => {
      const job = queue.getRecentJobs().find((j) => j.status === 'printing');
      if (job) job.onScreen = shown;
    }),
    { timeoutMs: PHONE_JOB_MS },
  );
  return queue;
}

/** What the phone says about a job: "sent" is all it can know, the paper is the person's to check. */
export function phoneJobWords(job: Pick<PrintJobStatus, 'status' | 'onScreen'>): string {
  if (job.status === 'printed') return job.onScreen ? 'preview only' : 'sent to the printer';
  return job.status === 'failed' ? 'not finished' : job.status;
}
