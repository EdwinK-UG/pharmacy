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
import { getCurrentUser } from '../auth/session.js';
import { getTauriInvoke } from '../db/client.js';
import { showPrintOnScreen } from './on-screen.js';
import { loadPrintSettings, type PrintSettings } from './print-settings.js';
import { testLabelBytes, testReceiptBytes } from './test-prints.js';

/**
 * Printing in the Android phone app: the same bytes as on the desktop (ESC/POS and TSPL), sent to a
 * paired Bluetooth printer, to a network printer on port 9100, or to a printer on a USB cable
 * (src-tauri/src/phone_print.rs).
 *
 * The shell sends a job once and says how it ended. A job that did not finish is never sent again by
 * itself: the document shows on screen with the reason, and printing it again is the person's choice
 * (Reprint, which is written down and never opens the drawer).
 */

export type PhonePrinter =
  | { kind: 'bluetooth'; address: string; name: string }
  | { kind: 'network'; address: string }
  /**
   * The address is the maker's and the model's number. Cheap printers of different kinds can share
   * both, so the name counts too. Android's own number for the port is new each time.
   */
  | { kind: 'usb'; address: string; name: string };

/**
 * The choice "Which printer do you have?" on the phone: five kinds instead of the long list. Every
 * model of a kind has the same settings, and the first one is saved. The last entry is any other
 * printer, where the paper width decides between the two.
 */
export const PHONE_MODELS: readonly { name: string; ids: readonly [string, ...string[]] }[] = [
  { name: 'Small Bluetooth printer, 58 mm (P58E, PT-210)', ids: ['portable-58'] },
  {
    name: 'Xprinter, Rongta or Gprinter 58 mm (XP-58)',
    ids: ['xprinter-xp-58', 'rongta-rp58', 'gprinter-gp-58'],
  },
  { name: 'Xprinter 80 mm (XP-80, XP-Q80)', ids: ['xprinter-xp-80', 'xprinter-xp-q80'] },
  { name: 'Epson 80 mm (TM-T20, TM-T82)', ids: ['epson-tm-t20', 'epson-tm-t82'] },
  {
    name: 'Rongta or Gprinter 80 mm (RP80, GP-80)',
    ids: ['rongta-rp80', 'gprinter-gp-80', 'hprt-tp805'],
  },
  { name: 'Another printer', ids: ['generic-80', 'generic-58'] },
];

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
  const cable = /^usb:([0-9a-f]{4}:[0-9a-f]{4})(?: (.*))?$/i.exec(saved);
  if (cable?.[1])
    return { kind: 'usb', address: cable[1].toLowerCase(), name: cable[2] ?? 'USB printer' };
  const address = saved.startsWith('network:') ? saved.slice('network:'.length) : '';
  return isPrinterAddress(address) ? { kind: 'network', address } : null;
}

export function savePhonePrinter(printer: PhonePrinter): string {
  if (printer.kind === 'network') return `network:${printer.address}`;
  return printer.kind === 'bluetooth'
    ? `bluetooth:${printer.address.toUpperCase()} ${printer.name}`
    : `usb:${printer.address} ${printer.name}`;
}

export function phonePrinterName(printer: PhonePrinter): string {
  return printer.kind === 'network' ? printer.address : printer.name;
}

export function samePhonePrinter(a: PhonePrinter | null, b: PhonePrinter | null): boolean {
  if (!a || !b || a.kind !== b.kind || a.address !== b.address) return false;
  return a.kind !== 'usb' || b.kind !== 'usb' || a.name === b.name;
}

/** The fixed words the shell answers with (phone_print.rs, BluetoothPrinters.kt, UsbPrinters.kt). */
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
  noUsb: 'This phone cannot use a printer on a USB cable.',
  usbGone: 'The printer is not plugged in. Check the cable and that the printer is on.',
  usbOther: 'A different printer is plugged in. Choose it again in Print setup.',
  usbPermission: 'Tap OK when the phone asks to let DawaTill use the printer.',
  usbTwins: 'Two printers of the same kind are plugged in. Unplug one of them.',
};

export function phonePrintProblem(outcome: string, reason: string | null | undefined): string {
  if (outcome === 'notSent')
    return `Nothing was printed. ${REASONS[reason ?? ''] ?? 'Check the printer, then try again.'}`;
  return 'The printer stopped part way, so some of it may be printed. Check the paper before you print again.';
}

interface PrinterList {
  printers: PhonePrinter[];
  /** Why there is no list, in words for the screen. */
  problem: string | null;
}

/** The devices paired with this phone. Asks for Android's permission, so call it from Print setup only. */
export async function listBluetoothPrinters(): Promise<PrinterList> {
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

/** The printers plugged into this phone. Android asks about one only when a job goes to it. */
export async function listUsbPrinters(): Promise<PrinterList> {
  const answer = await getTauriInvoke()?.<{
    printers?: { name: string; address: string }[];
    reason?: string;
  }>('phone_usb_printers');
  if (!answer?.printers)
    return {
      printers: [],
      problem: REASONS[answer?.reason ?? 'noUsb'] ?? REASONS['noUsb'] ?? null,
    };
  const printers = answer.printers.map((p): PhonePrinter => ({ kind: 'usb', ...p }));
  // The same maker, model and name twice: nothing tells the two apart.
  if (new Set(printers.map(savePhonePrinter)).size < printers.length)
    return { printers: [], problem: REASONS['usbTwins'] ?? null };
  return {
    printers,
    problem:
      printers.length > 0
        ? null
        : 'No USB printer found. Plug it into the phone with a USB (OTG) adapter, turn it on, then try again.',
  };
}

/** A job that was not wholly sent, in words for the screen. */
export class PhonePrintError extends Error {
  constructor(
    message: string,
    /** Nothing reached the printer. Otherwise some of it may be on paper. */
    readonly nothingSent: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'PhonePrintError';
  }
}

/** Sends one job. Resolves only when all of it was sent; otherwise the error says what is known. */
export async function sendToPhonePrinter(printer: PhonePrinter, bytes: Uint8Array): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) throw new PhonePrintError(phonePrintProblem('notSent', null), true);
  let report: { outcome: string; reason?: string | null };
  try {
    report = await invoke('phone_print', {
      printer:
        printer.kind === 'usb'
          ? { kind: printer.kind, address: printer.address, name: printer.name }
          : { kind: printer.kind, address: printer.address },
      bytes: Array.from(bytes),
    });
  } catch (err) {
    // The shell refused the job before it touched a printer.
    const why = err instanceof Error ? err.message : String(err);
    throw new PhonePrintError(`Nothing was printed. ${why}`, true, { cause: err });
  }
  if (report.outcome !== 'sent')
    throw new PhonePrintError(
      phonePrintProblem(report.outcome, report.reason),
      report.outcome === 'notSent',
    );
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

type ShowOnScreen = (
  html: string,
  kind: HtmlPrintKind,
  problem?: string,
  printed?: boolean,
) => Promise<void>;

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
    /** Who asked for the job that is printing now. A document opens for nobody else. */
    private readonly owner: () => string | null = () => getCurrentUser()?.id ?? null,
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
    const owner = this.owner();
    const screen = (problem?: string, printed?: boolean) =>
      new BrowserPrintTransport((html, kind) =>
        (getCurrentUser()?.id ?? null) === owner
          ? this.show(html, kind, problem, printed)
          : Promise.reject(new Error('Someone else is signed in now.')),
      );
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
      const printed = !(err instanceof PhonePrintError && err.nothingSent);
      // Locked, or someone else signed in: no document on screen, the job is still marked failed.
      await job(screen(problem, printed)).catch(() => undefined);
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
  // A job can wait behind a long one while the till is locked and someone else signs in.
  const owners = new Map<string, string | null>();
  const printing = () => queue.getRecentJobs().find((j) => j.status === 'printing');
  const queue: BackgroundPrintQueue = new BackgroundPrintQueue(
    new PhonePrintTransport(
      (shown) => {
        const job = printing();
        if (job) job.onScreen = shown;
      },
      undefined,
      undefined,
      undefined,
      () => owners.get(printing()?.id ?? '') ?? null,
    ),
    { timeoutMs: PHONE_JOB_MS },
  );
  queue.subscribe(() => {
    for (const job of queue.getRecentJobs()) {
      if (!stillPrinting(job)) owners.delete(job.id);
      else if (!owners.has(job.id)) owners.set(job.id, getCurrentUser()?.id ?? null);
    }
  });
  return queue;
}

/** Reprint waits for these: the shell would refuse a second job, after it was written down. */
export function stillPrinting(job: Pick<PrintJobStatus, 'status'> | null): boolean {
  return job?.status === 'queued' || job?.status === 'printing';
}

/** What the phone says about a job: "sent" is all it can know, the paper is the person's to check. */
export function phoneJobWords(job: Pick<PrintJobStatus, 'status' | 'onScreen'>): string {
  if (job.status === 'printed') return job.onScreen ? 'preview only' : 'sent to the printer';
  return job.status === 'failed' ? 'not finished' : job.status;
}
