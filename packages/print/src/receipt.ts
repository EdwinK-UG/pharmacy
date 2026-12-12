import { EscPosBuilder, type CodePage, type CutMode, type DrawerPulse } from './escpos.js';
import { EN_MESSAGES, paymentMethodText, type PrintMessages, type WarningCode } from './i18n.js';
import {
  labelLines,
  watermarkMeta,
  type LabelDocument,
  type PrintIdentity,
  type PrintLine,
} from './label.js';
import {
  centerLine,
  centerWrapped,
  escapeHtml,
  fmtUgx,
  formatKampalaTimestamp,
  padLine,
  padLines,
  presentOrNull,
  wrapText,
} from './text.js';

export interface ReceiptLineItem {
  /** The catalogue product. Lines of one product (FEFO batch splits) share one dose label. */
  productId?: string | null;
  /** Brand and strength, e.g. "Panadol 500mg". */
  name: string;
  /** Generic (INN) name, printed on the dose label / slip when known. */
  genericName?: string | null;
  qty: number;
  unitLabel: string;
  /**
   * Base units (tablets, ml...) in ONE `unitLabel`, and the base unit's name. With both set, a
   * FEFO split across a pack line and a loose-unit line (1 box + 20 tablets) still prints ONE
   * label, with the quantity totalled in the base unit.
   */
  baseQty?: number;
  baseUnitLabel?: string;
  unitPriceUgx: number;
  lineTotalUgx: number;
  /** Dose text from the counter shorthand (e.g. `1x3x5`). */
  labelInstructions?: string | null;
  /** Standard warning codes for this item; defaults to "Keep out of reach of children". */
  warnings?: readonly WarningCode[];
}

export interface ReceiptPaymentItem {
  method: string;
  amountUgx: number;
  ref?: string | null;
}

export interface ReceiptDocument extends PrintIdentity {
  receiptNumber: string;
  issuedAtIso: string;
  cashierName: string;
  /** Patient / customer, when the cashier captured one (optional). */
  patientName?: string | null;
  /** Printed on the dose label / slip; blank leaves a write-in line. */
  dispenserInitials?: string | null;
  lines: readonly ReceiptLineItem[];
  subtotalUgx: number;
  discountUgx: number;
  roundingUgx: number;
  totalUgx: number;
  payments: readonly ReceiptPaymentItem[];
  changeUgx: number;
}

/**
 * How dose instructions appear on the 80 mm receipt (PLAN §9.6):
 * - `list`    a compact list (the backup copy when a label printer prints the real labels);
 * - `tearOff` one self-contained slip per item, each with pharmacy, drug, dose, warnings and
 *             initials, for pharmacies with no label printer (the "budget" setup);
 * - `none`    no dose section.
 */
export type DoseSection = 'list' | 'tearOff' | 'none';

export interface ReceiptOptions {
  dose?: DoseSection;
  /**
   * Print the "Powered by DawaTill" credit (default true). Only a deliberately issued licence
   * (`showAttribution: false`, Q14) turns it off; unlicensed, test and demo builds always print it.
   */
  poweredBy?: boolean;
  messages?: PrintMessages;
  /**
   * Characters per line (default 42, the conservative 80 mm figure). A 58 mm printer is about 32 and
   * a full-width 80 mm one 48 (printer presets set it). Kept between 24 and 64.
   */
  cols?: number;
  /** A line or two printed above "Thank you" (the pharmacy's own words); empty prints nothing. */
  footer?: string;
  /** The printer's code page, sent once at the start of the job (default cp437). */
  codePage?: CodePage;
  /** How the receipt ends (default a partial cut; `none` for printers with no cutter). */
  cut?: CutMode;
  /** Open the cash drawer when the sale includes a cash payment (default off). */
  drawer?: DrawerPulse;
}

/** 80 mm paper, 72 mm printable, 42 columns of font A (conservative for cheap printers). */
export const COLS_80MM = 42;

/** Characters per line: a whole number between 24 and 64 (anything else falls back to 42). */
export function clampCols(cols: number | undefined): number {
  if (cols === undefined || !Number.isFinite(cols)) return COLS_80MM;
  return Math.min(64, Math.max(24, Math.trunc(cols)));
}

/**
 * The "powered by" credit, the last line of the customer's receipt. Every client build carries it
 * by default (owner decision 2026-12-02, Q14); only a licence issued with `--no-attribution` omits it. Printers are ASCII-only here, so the separator is a plain hyphen. On a
 * narrow roll (58 mm is about 32 columns) it drops the address and keeps the name.
 */
export function poweredByLine(cols: number): string {
  const full = 'Powered by DawaTill - dawatill.app';
  return full.length <= cols ? full : 'Powered by DawaTill'.slice(0, cols);
}

/** The receipt as styled lines: the customer's receipt, then zero or more tear-off slips. */
export interface ReceiptLayout {
  body: PrintLine[];
  slips: PrintLine[][];
}

/**
 * One label document per ITEM that has dose instructions. FEFO may split one item across batches
 * (two receipt lines, e.g. 8 + 4 strips); the patient still takes one course, so those lines share
 * ONE label with the quantities added up (a label reading 8 on one pack and 4 on another would
 * be wrong). Lines are the same item when product (or name), unit, dose text and warnings match.
 * The receipt body keeps its per-batch lines.
 */
export function labelDocumentsFromReceipt(doc: ReceiptDocument): LabelDocument[] {
  interface Group {
    line: ReceiptLineItem;
    instructions: string;
    qty: number;
    baseTotal: number | null;
    unitLabels: Set<string>;
  }
  const groups = new Map<string, Group>();
  for (const l of doc.lines) {
    const instructions = presentOrNull(l.labelInstructions);
    if (!instructions) continue;
    const warnings = [...(l.warnings ?? [])].sort().join(',');
    // Group by BASE unit when known, so a pack line and a loose-unit line of the same item meet.
    const canConvert = l.baseQty !== undefined && l.baseQty > 0 && !!l.baseUnitLabel;
    const unitKey = canConvert ? `base:${l.baseUnitLabel as string}` : `unit:${l.unitLabel}`;
    const key = JSON.stringify([l.productId ?? l.name, unitKey, instructions, warnings]);
    const base = canConvert ? l.qty * (l.baseQty as number) : null;
    const existing = groups.get(key);
    if (existing) {
      existing.qty += l.qty;
      existing.baseTotal =
        existing.baseTotal !== null && base !== null ? existing.baseTotal + base : null;
      existing.unitLabels.add(l.unitLabel);
    } else {
      groups.set(key, {
        line: l,
        instructions,
        qty: l.qty,
        baseTotal: base,
        unitLabels: new Set([l.unitLabel]),
      });
    }
  }
  return [...groups.values()].map(({ line: l, instructions, qty, baseTotal, unitLabels }) => {
    // One unit throughout: keep it ("12 strips"). Mixed packs and loose units: total in base units.
    const mixed = unitLabels.size > 1 && baseTotal !== null;
    return {
      tradingName: doc.tradingName,
      legalName: doc.legalName ?? null,
      address: doc.address,
      phone: doc.phone ?? null,
      tin: doc.tin ?? null,
      watermark: doc.watermark ?? null,
      stamp: doc.stamp ?? null,
      patientName: doc.patientName ?? null,
      itemName: l.name,
      genericName: l.genericName ?? null,
      instructions,
      qty: mixed ? baseTotal : qty,
      unitLabel: mixed ? (l.baseUnitLabel as string) : l.unitLabel,
      issuedAtIso: doc.issuedAtIso,
      dispenserInitials: doc.dispenserInitials ?? null,
      ...(l.warnings ? { warnings: l.warnings } : {}),
      receiptNumber: doc.receiptNumber,
    };
  });
}

export function layoutReceipt(doc: ReceiptDocument, opts: ReceiptOptions = {}): ReceiptLayout {
  const m = opts.messages ?? EN_MESSAGES;
  const dose = opts.dose ?? 'list';
  const cols = clampCols(opts.cols);
  const sep: PrintLine = { text: '-'.repeat(cols) };
  const body: PrintLine[] = [];

  // A TEST build says so on top of every receipt, and again at the bottom (ADR-016).
  const stamp = presentOrNull(doc.stamp);
  if (stamp) {
    for (const text of centerWrapped(stamp, cols)) body.push({ text, bold: true });
    body.push(sep);
  }

  // Identity: name and address ALWAYS; legal name and TIN only when present.
  for (const text of centerWrapped(doc.tradingName.toUpperCase(), cols)) {
    body.push({ text, bold: true });
  }
  const legal = presentOrNull(doc.legalName);
  if (legal && legal.toLowerCase() !== doc.tradingName.trim().toLowerCase()) {
    for (const text of centerWrapped(legal, cols)) body.push({ text });
  }
  for (const text of centerWrapped(doc.address.trim(), cols)) body.push({ text });
  const phone = presentOrNull(doc.phone);
  if (phone) body.push({ text: centerLine(`${m.receipt.tel}: ${phone}`, cols) });
  const tin = presentOrNull(doc.tin);
  if (tin) body.push({ text: centerLine(`${m.receipt.tin}: ${tin}`, cols) });
  body.push(sep);
  for (const text of padLines(
    `${m.receipt.receipt}: ${doc.receiptNumber}`,
    formatKampalaTimestamp(doc.issuedAtIso),
    cols,
  )) {
    body.push({ text });
  }
  body.push({ text: `${m.receipt.cashier}: ${doc.cashierName}` });
  body.push(sep);

  for (const line of doc.lines) {
    for (const text of wrapText(line.name, cols)) body.push({ text });
    for (const text of padLines(
      `${String(line.qty)} ${line.unitLabel} x ${fmtUgx(line.unitPriceUgx)}`,
      fmtUgx(line.lineTotalUgx),
      cols,
      '  ',
    )) {
      body.push({ text });
    }
  }

  body.push(sep);
  body.push({ text: padLine(m.receipt.subtotal, fmtUgx(doc.subtotalUgx), cols) });
  if (doc.discountUgx > 0) {
    body.push({ text: padLine(m.receipt.discount, `-${fmtUgx(doc.discountUgx)}`, cols) });
  }
  if (doc.roundingUgx !== 0) {
    body.push({ text: padLine(m.receipt.rounding, fmtUgx(doc.roundingUgx), cols) });
  }
  body.push({ text: padLine(m.receipt.total, fmtUgx(doc.totalUgx), cols), bold: true });
  body.push(sep);

  for (const pay of doc.payments) {
    const method = paymentMethodText(pay.method, m);
    const label = pay.ref ? `${method} (${pay.ref})` : method;
    for (const text of padLines(label, fmtUgx(pay.amountUgx), cols)) body.push({ text });
  }
  if (doc.changeUgx > 0) {
    body.push({ text: padLine(m.receipt.change, fmtUgx(doc.changeUgx), cols) });
  }

  const labels = labelDocumentsFromReceipt(doc);
  const slips: PrintLine[][] = [];
  if (labels.length > 0 && dose === 'list') {
    body.push(sep);
    body.push({ text: centerLine(`--- ${m.receipt.doseHeading} ---`, cols), bold: true });
    for (const l of labels) {
      for (const text of wrapText(`${l.itemName}:`, cols)) body.push({ text });
      for (const text of wrapText(l.instructions, cols - 2)) body.push({ text: `  ${text}` });
    }
  }
  if (labels.length > 0 && dose === 'tearOff') {
    // One slip per item. The pharmacy name and address repeat on every slip, so a slip handed to
    // a patient on its own still identifies who dispensed it (s.13(4)(a)).
    for (const l of labels) {
      slips.push([
        { text: centerLine(`- - - ${m.label.cutHere} - - -`, cols) },
        ...labelLines(l, cols, m),
      ]);
    }
  }

  body.push(sep);
  const footer = (opts.footer ?? '').trim();
  if (footer !== '') {
    // The footer is at most 120 characters (the settings keep it so), so every line is printed.
    for (const text of centerWrapped(footer, cols)) body.push({ text });
  }
  body.push({ text: centerLine(m.receipt.thanks, cols) });
  if (opts.poweredBy !== false) body.push({ text: centerLine(poweredByLine(cols), cols) });
  if (stamp) {
    body.push(sep);
    for (const text of centerWrapped(stamp, cols)) body.push({ text, bold: true });
  }
  return { body, slips };
}

function linesToText(lines: readonly PrintLine[]): string {
  return lines.map((l) => l.text).join('\n');
}

/**
 * The 80 mm receipt as plain text (the ESC/POS body and the on-screen preview).
 * TIN is included ONLY when provided.
 */
export function formatReceiptText(doc: ReceiptDocument, opts: ReceiptOptions = {}): string {
  const { body, slips } = layoutReceipt(doc, opts);
  const parts = [linesToText(body), ...slips.map(linesToText)];
  return `${parts.join('\n')}\n`;
}

/** ESC/POS bytes for the 80 mm receipt: init, bold headings, feed and a partial cut. */
export function formatEscPosReceipt(doc: ReceiptDocument, opts: ReceiptOptions = {}): Uint8Array {
  const { body, slips } = layoutReceipt(doc, opts);
  const b = new EscPosBuilder().init(opts.codePage).font('A');
  for (const l of body) b.line(l.text, { bold: l.bold === true });
  for (const slip of slips) {
    for (const l of slip) b.line(l.text, { bold: l.bold === true });
  }
  b.feed(3).cut(opts.cut);
  // The drawer opens only for a sale with cash in it (a card or mobile-money sale leaves it shut).
  if (opts.drawer && doc.payments.some((p) => p.method === 'cash' && p.amountUgx > 0))
    b.drawer(opts.drawer);
  return b.build();
}

function linesToHtml(lines: readonly PrintLine[]): string {
  return lines
    .map((l) => (l.bold ? `<b>${escapeHtml(l.text)}</b>` : escapeHtml(l.text)))
    .join('\n');
}

/**
 * Printable HTML receipt for the browser-print fallback (and "Save as PDF"). Same lines as the
 * ESC/POS output, so the two never disagree; each tear-off slip is kept whole on one sheet.
 */
export function formatReceiptHtml(doc: ReceiptDocument, opts: ReceiptOptions = {}): string {
  const m = opts.messages ?? EN_MESSAGES;
  const { body, slips } = layoutReceipt(doc, opts);
  const slipHtml = slips
    .map((s, i) => `<pre class="slip" data-slip="${String(i + 1)}">${linesToHtml(s)}</pre>`)
    .join('\n');
  return `<!doctype html>
<html lang="${escapeHtml(m.locale)}">
<head>
<meta charset="utf-8" />
${watermarkMeta(doc.watermark)}<title>${escapeHtml(m.receipt.receipt)} ${escapeHtml(doc.receiptNumber)}</title>
<style>
  @page { size: 80mm auto; margin: 4mm; }
  body { font-family: monospace; font-size: 12px; width: 72mm; margin: 0 auto; color: #000; }
  pre { white-space: pre-wrap; margin: 0; }
  .slip { break-inside: avoid; page-break-inside: avoid; margin-top: 3mm; }
</style>
</head>
<body>
<pre class="receipt" data-doc="receipt">${linesToHtml(body)}</pre>
${slipHtml}
</body>
</html>`;
}
