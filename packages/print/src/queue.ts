import type { BarcodeStickerDoc } from './barcode.js';
import type { LabelDocument, LabelSize } from './label.js';
import type { ReceiptDocument, ReceiptOptions } from './receipt.js';
import type { PrinterTransport } from './transports.js';

export interface PrintJobStatus {
  id: string;
  kind: 'receipt' | 'labels' | 'stickers';
  /** The sale this job belongs to, for the status line and for reprints. */
  receiptNumber: string;
  status: 'queued' | 'printing' | 'printed' | 'failed';
  error?: string;
  /** Shown on screen, not on paper (the phone app with no printer chosen). */
  onScreen?: boolean;
}

type JobPayload =
  | { kind: 'receipt'; doc: ReceiptDocument; options: ReceiptOptions }
  | { kind: 'labels'; docs: readonly LabelDocument[]; size: LabelSize }
  | { kind: 'stickers'; docs: readonly BarcodeStickerDoc[]; size: LabelSize };

export interface PrintQueueOptions {
  /** A transport call that has not finished after this long is marked failed (default 30 s). */
  timeoutMs?: number;
}

const MAX_KEPT = 50;

/**
 * Non-blocking background print queue (PLAN §4.1 and §4.3). Enqueueing returns at once, so the
 * cashier starts the next sale without waiting; a printer that is off, jammed, or whose dialog is
 * never answered marks that job `failed` (with a Reprint) and never holds up the jobs behind it
 * or the counter.
 */
export class BackgroundPrintQueue {
  private readonly queue: Array<{ id: string; payload: JobPayload }> = [];
  private readonly payloads = new Map<string, JobPayload>();
  private readonly statuses: PrintJobStatus[] = [];
  private readonly listeners = new Set<() => void>();
  private processing = false;
  private nextId = 1;
  private readonly timeoutMs: number;

  constructor(
    private readonly transport: PrinterTransport,
    opts: PrintQueueOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  /** Queues a receipt (with its dose section as configured in `options`). */
  enqueue(doc: ReceiptDocument, options: ReceiptOptions = {}): PrintJobStatus {
    return this.add({ kind: 'receipt', doc, options }, doc.receiptNumber);
  }

  /** Queues one job of in-store barcode stickers (P1). `title` shows in the print status line. */
  enqueueStickers(
    docs: readonly BarcodeStickerDoc[],
    size: LabelSize,
    title = 'Barcode stickers',
  ): PrintJobStatus {
    return this.add({ kind: 'stickers', docs, size }, title);
  }

  /** Queues one print job holding every dispensing label of a sale. */
  enqueueLabels(
    docs: readonly LabelDocument[],
    size: LabelSize,
    receiptNumber: string,
  ): PrintJobStatus {
    return this.add({ kind: 'labels', docs, size }, receiptNumber);
  }

  /**
   * Puts a printed or failed job back in the queue (a jam, a reprint request). A receipt printed
   * again never opens the cash drawer: only the sale's own first print does (ADR-034).
   */
  retry(id: string): PrintJobStatus | null {
    const stored = this.payloads.get(id);
    const status = this.statuses.find((s) => s.id === id);
    if (!stored || !status || status.status === 'queued' || status.status === 'printing') {
      return null;
    }
    const payload: JobPayload =
      stored.kind === 'receipt'
        ? { ...stored, options: { ...stored.options, drawer: 'off' } }
        : stored;
    this.payloads.set(id, payload);
    status.status = 'queued';
    delete status.error;
    this.notify();
    this.queue.push({ id, payload });
    void this.drain();
    return status;
  }

  getRecentJobs(): readonly PrintJobStatus[] {
    return this.statuses;
  }

  /**
   * Calls `listener` after every status change (queued, printing, printed, failed), so a screen
   * can show the real state. Returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        // A broken screen must not stop printing.
      }
    }
  }

  /** Resolves when everything queued so far has finished (tests, and "wait before closing"). */
  async idle(): Promise<void> {
    while (this.processing || this.queue.length > 0) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  private add(payload: JobPayload, receiptNumber: string): PrintJobStatus {
    const id = `pj-${String(this.nextId++)}`;
    const entry: PrintJobStatus = { id, kind: payload.kind, receiptNumber, status: 'queued' };
    this.statuses.unshift(entry);
    this.payloads.set(id, payload);
    while (this.statuses.length > MAX_KEPT) {
      const dropped = this.statuses.pop();
      if (dropped) this.payloads.delete(dropped.id);
    }
    this.queue.push({ id, payload });
    this.notify();
    void this.drain();
    return entry;
  }

  private run(payload: JobPayload): Promise<void> {
    if (payload.kind === 'receipt')
      return this.transport.printReceipt(payload.doc, payload.options);
    if (payload.kind === 'stickers') {
      const t = this.transport;
      return t.printBarcodeStickers
        ? t.printBarcodeStickers(payload.docs, payload.size)
        : Promise.reject(new Error('This print path cannot print barcode stickers'));
    }
    return this.transport.printLabels(payload.docs, payload.size);
  }

  private async withTimeout(work: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Printer did not respond within ${String(this.timeoutMs)} ms`)),
        this.timeoutMs,
      );
    });
    try {
      await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async drain(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift();
        if (!next) continue;
        const statusObj = this.statuses.find((s) => s.id === next.id);
        if (statusObj) statusObj.status = 'printing';
        this.notify();
        try {
          // `run` can throw synchronously (a formatting bug): that is a failed job, not a crash.
          await this.withTimeout(Promise.resolve().then(() => this.run(next.payload)));
          if (statusObj) statusObj.status = 'printed';
        } catch (err) {
          if (statusObj) {
            statusObj.status = 'failed';
            statusObj.error = err instanceof Error ? err.message : String(err);
          }
        }
        this.notify();
      }
    } finally {
      this.processing = false;
    }
  }
}
