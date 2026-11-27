export interface ReceiptLineItem {
  name: string;
  qty: number;
  unitLabel: string;
  unitPriceUgx: number;
  lineTotalUgx: number;
  labelInstructions?: string | null;
}

export interface ReceiptPaymentItem {
  method: string;
  amountUgx: number;
  ref?: string | null;
}

export interface ReceiptDocument {
  tradingName: string;
  legalName: string;
  address: string;
  phone?: string | null;
  /** Printed ONLY when non-empty (Titanium pilot has no TIN). */
  tin?: string | null;
  receiptNumber: string;
  issuedAtIso: string;
  cashierName: string;
  lines: readonly ReceiptLineItem[];
  subtotalUgx: number;
  discountUgx: number;
  roundingUgx: number;
  totalUgx: number;
  payments: readonly ReceiptPaymentItem[];
  changeUgx: number;
}

const COLS_80MM = 42;

function fmtUgx(n: number): string {
  return `UGX ${n.toLocaleString('en-UG')}`;
}

function padLine(left: string, right: string, width = COLS_80MM): string {
  const maxLeft = Math.max(1, width - right.length - 1);
  const trimmedLeft = left.length > maxLeft ? left.slice(0, maxLeft) : left;
  const spaces = Math.max(1, width - trimmedLeft.length - right.length);
  return `${trimmedLeft}${' '.repeat(spaces)}${right}`;
}

function centerLine(text: string, width = COLS_80MM): string {
  if (text.length >= width) return text.slice(0, width);
  const leftPad = Math.floor((width - text.length) / 2);
  return `${' '.repeat(leftPad)}${text}`;
}

function formatKampalaTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Kampala',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

/**
 * Formats an 80mm receipt as plain text (used for ESC/POS body and text preview).
 * TIN is included ONLY when provided.
 */
export function formatReceiptText(doc: ReceiptDocument): string {
  const sep = '-'.repeat(COLS_80MM);
  const out: string[] = [
    centerLine(doc.tradingName.toUpperCase()),
    centerLine(doc.legalName),
    centerLine(doc.address),
  ];
  if (doc.phone) out.push(centerLine(`Tel: ${doc.phone}`));
  if (doc.tin) out.push(centerLine(`TIN: ${doc.tin}`));
  out.push(sep);
  out.push(padLine(`Receipt: ${doc.receiptNumber}`, formatKampalaTimestamp(doc.issuedAtIso)));
  out.push(`Cashier: ${doc.cashierName}`);
  out.push(sep);

  for (const line of doc.lines) {
    out.push(line.name.length > COLS_80MM ? line.name.slice(0, COLS_80MM) : line.name);
    out.push(
      padLine(
        `  ${String(line.qty)} ${line.unitLabel} x ${fmtUgx(line.unitPriceUgx)}`,
        fmtUgx(line.lineTotalUgx),
      ),
    );
  }

  out.push(sep);
  out.push(padLine('Subtotal', fmtUgx(doc.subtotalUgx)));
  if (doc.discountUgx > 0) {
    out.push(padLine('Discount', `-${fmtUgx(doc.discountUgx)}`));
  }
  if (doc.roundingUgx !== 0) {
    out.push(padLine('Rounding', fmtUgx(doc.roundingUgx)));
  }
  out.push(padLine('TOTAL', fmtUgx(doc.totalUgx)));
  out.push(sep);

  for (const pay of doc.payments) {
    const label = pay.ref ? `${pay.method} (${pay.ref})` : pay.method;
    out.push(padLine(label, fmtUgx(pay.amountUgx)));
  }
  if (doc.changeUgx > 0) {
    out.push(padLine('CHANGE', fmtUgx(doc.changeUgx)));
  }

  const doseLines = doc.lines.filter((l) => l.labelInstructions);
  if (doseLines.length > 0) {
    out.push(sep);
    out.push(centerLine('--- DOSAGE INSTRUCTIONS ---'));
    for (const l of doseLines) {
      const labelName = l.name.length > COLS_80MM - 1 ? l.name.slice(0, COLS_80MM - 1) : l.name;
      out.push(`${labelName}:`);
      out.push(`  ${l.labelInstructions ?? ''}`);
    }
  }

  out.push(sep);
  out.push(centerLine('Thank you. Get well soon!'));
  return `${out.join('\n')}\n`;
}

/**
 * Encodes an 80mm thermal ESC/POS byte buffer (INIT + text + feed + partial cut).
 */
export function formatEscPosReceipt(doc: ReceiptDocument): Uint8Array {
  const init = [0x1b, 0x40]; // ESC @
  const body = new TextEncoder().encode(formatReceiptText(doc));
  const feedAndCut = [0x0a, 0x0a, 0x0a, 0x1d, 0x56, 0x42, 0x00]; // LF x3 + GS V B 0
  const result = new Uint8Array(init.length + body.length + feedAndCut.length);
  result.set(init, 0);
  result.set(body, init.length);
  result.set(feedAndCut, init.length + body.length);
  return result;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Formats an 80mm printable HTML receipt for browser-print fallback.
 */
export function formatReceiptHtml(doc: ReceiptDocument): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Receipt ${escapeHtml(doc.receiptNumber)}</title>
<style>
  @page { size: 80mm auto; margin: 4mm; }
  body { font-family: monospace; font-size: 12px; width: 72mm; margin: 0 auto; color: #000; }
  pre { white-space: pre-wrap; margin: 0; }
</style>
</head>
<body><pre>${escapeHtml(formatReceiptText(doc))}</pre></body>
</html>`;
}

export interface PrinterTransport {
  readonly kind: string;
  printReceipt(doc: ReceiptDocument): Promise<void>;
}

/**
 * In-memory transport for unit tests, headless E2E, and "no physical printer" mode.
 */
export class MockPrinterTransport implements PrinterTransport {
  readonly kind = 'mock';
  readonly printed: Array<{ doc: ReceiptDocument; escPosBytes: Uint8Array }> = [];

  async printReceipt(doc: ReceiptDocument): Promise<void> {
    this.printed.push({ doc, escPosBytes: formatEscPosReceipt(doc) });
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

/**
 * Browser-print fallback using a hidden iframe so the POS tab never navigates away.
 */
export class BrowserPrintTransport implements PrinterTransport {
  readonly kind = 'browser-print';

  async printReceipt(doc: ReceiptDocument): Promise<void> {
    const g = globalThis as unknown as { document?: MinimalDocument };
    if (!g.document) return;
    const iframe = g.document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    g.document.body.appendChild(iframe);
    try {
      const win = iframe.contentWindow;
      if (!win) return;
      win.document.open();
      win.document.write(formatReceiptHtml(doc));
      win.document.close();
      win.focus();
      win.print();
    } finally {
      setTimeout(() => iframe.remove(), 1000);
    }
  }
}

export interface PrintJobStatus {
  id: string;
  receiptNumber: string;
  status: 'queued' | 'printing' | 'printed' | 'failed';
  error?: string;
}

/**
 * Non-blocking background print queue (PLAN §4.1 & §4.3):
 * Enqueueing a receipt returns immediately so the cashier can start the next sale without waiting.
 */
export class BackgroundPrintQueue {
  private readonly queue: Array<{ id: string; doc: ReceiptDocument }> = [];
  private readonly statuses: PrintJobStatus[] = [];
  private processing = false;
  private nextId = 1;

  constructor(private readonly transport: PrinterTransport) {}

  enqueue(doc: ReceiptDocument): PrintJobStatus {
    const id = `pj-${String(this.nextId++)}`;
    const entry: PrintJobStatus = {
      id,
      receiptNumber: doc.receiptNumber,
      status: 'queued',
    };
    this.statuses.unshift(entry);
    if (this.statuses.length > 50) this.statuses.length = 50;
    this.queue.push({ id, doc });
    void this.drain();
    return entry;
  }

  getRecentJobs(): readonly PrintJobStatus[] {
    return this.statuses;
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
        try {
          await this.transport.printReceipt(next.doc);
          if (statusObj) statusObj.status = 'printed';
        } catch (err) {
          if (statusObj) {
            statusObj.status = 'failed';
            statusObj.error = err instanceof Error ? err.message : String(err);
          }
        }
      }
    } finally {
      this.processing = false;
    }
  }
}
