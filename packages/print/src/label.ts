import { EscPosBuilder } from './escpos.js';
import {
  DEFAULT_WARNINGS,
  EN_MESSAGES,
  warningTexts,
  type PrintMessages,
  type WarningCode,
} from './i18n.js';
import { escapeHtml, formatKampalaDate, presentOrNull, wrapText } from './text.js';

/**
 * Pharmacy identity as printed on every document.
 *
 * The caller passes it in (from the single tenant source: `apps/web/src/tenant.ts` until M11, the
 * verified licence after). Name and address are always printed; the TIN only when it is set.
 */
export interface PrintIdentity {
  tradingName: string;
  legalName?: string | null;
  address: string;
  phone?: string | null;
  /** Printed ONLY when non-blank (the pilot pharmacy has no TIN: PLAN §3.1 principle 6). */
  tin?: string | null;
  /** Licence-ID watermark (PLAN §14.3 layer 4): written into the document's metadata, never printed. */
  watermark?: DocumentWatermark | null;
  /**
   * Printed in bold at the top of every receipt, label and slip when set. Only a TEST build sets it
   * ("TEST — NOT FOR SALE", ADR-016); production documents never carry it.
   */
  stamp?: string | null;
}

export interface DocumentWatermark {
  licenceId: string;
  tag: string;
}

/** `<meta>` tags that carry the watermark in the saved/printed HTML (empty when there is none). */
export function watermarkMeta(w: DocumentWatermark | null | undefined): string {
  if (!w) return '';
  return `<meta name="dawa-licence-id" content="${escapeHtml(w.licenceId)}" />\n<meta name="dawa-watermark" content="${escapeHtml(w.tag)}" />\n`;
}

/** One dispensing label (PLAN §4.5 / §9.6): one item, one pack. */
export interface LabelDocument extends PrintIdentity {
  /** Printed when known (optional everywhere: HANDOFF §4 rule 11). */
  patientName?: string | null;
  /** Brand and strength, e.g. "Panadol 500mg". */
  itemName: string;
  /** Generic (INN) name, printed under the brand when present and different. */
  genericName?: string | null;
  /** From the counter shorthand (e.g. `1x3x5`), never free clinical text. */
  instructions: string;
  qty: number;
  unitLabel: string;
  issuedAtIso: string;
  dispenserInitials?: string | null;
  /** Standard warning codes; defaults to "Keep out of reach of children". */
  warnings?: readonly WarningCode[];
  receiptNumber?: string | null;
}

export type LabelSize = '50x30' | '60x40';

export interface LabelSpec {
  widthMm: number;
  heightMm: number;
  /** Characters per line in ESC/POS font B (9 dots wide) across the printable width. */
  cols: number;
  /** Lines that fit at 20-dot line spacing, leaving a small margin. */
  maxLines: number;
  /** Dots of line spacing used for the ESC/POS output. */
  lineDots: number;
}

/**
 * Geometry of the two supported label stocks at 203 dpi (8 dots/mm).
 * 50 mm stock prints ~48 mm = 384 dots (42 columns of font B); 60 mm prints ~56 mm = 448 dots
 * (49 columns). 30 mm / 40 mm stock = 240 / 320 dots of height at 20 dots per line.
 * Pilot hardware check: confirm the printer's real printable width and gap settings (RUNBOOK).
 */
export const LABEL_SPECS: Record<LabelSize, LabelSpec> = {
  '50x30': { widthMm: 50, heightMm: 30, cols: 42, maxLines: 11, lineDots: 20 },
  '60x40': { widthMm: 60, heightMm: 40, cols: 49, maxLines: 15, lineDots: 20 },
};

export const LABEL_SIZES: readonly LabelSize[] = ['50x30', '60x40'];

export interface PrintLine {
  text: string;
  bold?: boolean;
}

/** Everything a label or tear-off slip shows, resolved once so every format agrees. */
export interface LabelContent {
  identity: { name: string; addressLines: string[]; tin: string | null };
  /** The test-build stamp, or null (always null in production). */
  stamp: string | null;
  patient: string | null;
  itemName: string;
  genericName: string | null;
  qtyText: string;
  dateText: string;
  initials: string | null;
  instructions: string;
  warnings: string[];
}

export function buildLabelContent(
  doc: LabelDocument,
  messages: PrintMessages = EN_MESSAGES,
): LabelContent {
  const address = doc.address.trim();
  const phone = presentOrNull(doc.phone);
  const generic = presentOrNull(doc.genericName);
  const itemName = doc.itemName.trim();
  return {
    identity: {
      name: doc.tradingName.trim(),
      addressLines: [address, ...(phone ? [`${messages.receipt.tel}: ${phone}`] : [])].filter(
        (l) => l.length > 0,
      ),
      tin: presentOrNull(doc.tin),
    },
    stamp: presentOrNull(doc.stamp),
    patient: presentOrNull(doc.patientName),
    itemName,
    genericName: generic && generic.toLowerCase() !== itemName.toLowerCase() ? generic : null,
    qtyText: `${String(doc.qty)} ${doc.unitLabel}`.trim(),
    dateText: formatKampalaDate(doc.issuedAtIso),
    initials: presentOrNull(doc.dispenserInitials),
    instructions: doc.instructions.trim(),
    warnings: warningTexts(doc.warnings ?? DEFAULT_WARNINGS, messages),
  };
}

/** The test-build stamp as bold lines (none in production). */
function stampLines(c: LabelContent, cols: number): PrintLine[] {
  return c.stamp ? wrapText(c.stamp, cols).map((text) => ({ text, bold: true })) : [];
}

/** The identity block: name (bold), address, TIN if set, then a rule. Always the first lines. */
function identityLines(c: LabelContent, cols: number): PrintLine[] {
  const out: PrintLine[] = [
    ...stampLines(c, cols),
    ...wrapText(c.identity.name.toUpperCase(), cols).map((text) => ({
      text,
      bold: true,
    })),
  ];
  for (const a of c.identity.addressLines) {
    for (const text of wrapText(a, cols)) out.push({ text });
  }
  return out;
}

/** Cuts a line to `max` characters, ending in `...` when something was removed. */
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 3)).trimEnd()}...`;
}

/**
 * The identity header of a PAGED label (50x30 has only 11 lines). The pharmacy name and address
 * always print, and the TIN prints whenever the owner has entered one; but a very long name plus
 * a long address plus a TIN must not eat the label (and, repeated on every continuation page,
 * leave no room for the dose). The header keeps its full wrapped name and address whenever at
 * least `MIN_BODY_LINES` lines stay free for the drug, quantity and the start of the dose; only when it
 * would not, the name and address are cut with `...`: never the TIN and never the dose.
 */
const MIN_BODY_LINES = 5;

function pagedHead(c: LabelContent, cols: number, maxLines: number, m: PrintMessages): PrintLine[] {
  const tin: PrintLine[] = c.identity.tin
    ? [{ text: clip(`${m.receipt.tin}: ${c.identity.tin}`, cols) }]
    : [];
  const rule: PrintLine = { text: '-'.repeat(cols) };
  const stamp = stampLines(c, cols);
  const room = Math.max(2, maxLines - MIN_BODY_LINES - tin.length - stamp.length - 1);
  const name = wrapText(c.identity.name.toUpperCase(), cols);
  const address = c.identity.addressLines.flatMap((a) => wrapText(a, cols));
  let nameKeep = name.length;
  let addrKeep = address.length;
  if (nameKeep + addrKeep > room) {
    // The name gets what it needs up to all but one line; the address gets the rest (at least one).
    nameKeep = Math.min(name.length, Math.max(1, room - Math.min(address.length, 1)));
    addrKeep = Math.max(0, room - nameKeep);
  }
  const cut = (lines: string[], keep: number, bold: boolean): PrintLine[] =>
    lines.slice(0, keep).map((text, i) => {
      const more = i === keep - 1 && lines.length > keep;
      return {
        text: more ? `${text.slice(0, cols - 3).trimEnd()}...` : text,
        ...(bold ? { bold } : {}),
      };
    });
  return [...stamp, ...cut(name, nameKeep, true), ...cut(address, addrKeep, false), ...tin, rule];
}

/**
 * The body of a label or slip as BLOCKS (patient, drug, quantity/date/initials, the dose, each
 * warning). Order is chosen so the facts a dispenser must never lose (drug, quantity, date,
 * initials) come BEFORE the dose and warnings. Pagination moves whole blocks, so a dose is never
 * split across two labels unless it is longer than a whole label.
 */
function bodyGroups(c: LabelContent, cols: number, messages: PrintMessages): PrintLine[][] {
  const groups: PrintLine[][] = [];
  const block = (text: string, bold = false): PrintLine[] =>
    wrapText(text, cols).map((t) => (bold ? { text: t, bold } : { text: t }));
  if (c.patient) groups.push(block(`${messages.label.patient}: ${c.patient}`));
  groups.push(block(c.itemName, true));
  if (c.genericName) groups.push(block(`(${c.genericName})`));
  const facts = `${messages.label.qty}: ${c.qtyText} | ${c.dateText}`;
  const by = `${messages.label.dispensedBy}: ${c.initials ?? '____'}`;
  groups.push(
    facts.length + 3 + by.length <= cols
      ? block(`${facts} | ${by}`)
      : [...block(facts), ...block(by)],
  );
  groups.push(block(c.instructions, true));
  for (const w of c.warnings) groups.push(block(`! ${w}`));
  return groups;
}

/** Lines of one tear-off slip / label body at `cols` columns, with no page limit. */
export function labelLines(
  doc: LabelDocument,
  cols: number,
  messages: PrintMessages = EN_MESSAGES,
): PrintLine[] {
  const c = buildLabelContent(doc, messages);
  const out = identityLines(c, cols);
  if (c.identity.tin) out.push({ text: `${messages.receipt.tin}: ${c.identity.tin}` });
  out.push({ text: '-'.repeat(cols) });
  out.push(...bodyGroups(c, cols, messages).flat());
  return out;
}

/**
 * Splits a label into pages of at most `maxLines`. Nothing is dropped: what does not fit moves to
 * a continuation label that repeats the pharmacy name and address and says what it continues, and
 * every label that is followed by another says so. (A silently clipped dose would be a
 * patient-safety fault.)
 */
export function paginateLabel(
  doc: LabelDocument,
  size: LabelSize,
  messages: PrintMessages = EN_MESSAGES,
): PrintLine[][] {
  const { cols, maxLines } = LABEL_SPECS[size];
  const c = buildLabelContent(doc, messages);
  const head: PrintLine[] = pagedHead(c, cols, maxLines, messages);
  const next: PrintLine = { text: `>> ${messages.label.continuedNext}`, bold: true };
  // At most two lines: a very long item name must not push the dose off the continuation label.
  const marker = (): PrintLine[] => {
    const lines = wrapText(`(${messages.label.continued}) ${c.itemName}`, cols);
    const kept = lines.slice(0, 2);
    if (lines.length > 2) kept[1] = `${(kept[1] ?? '').slice(0, cols - 3).trimEnd()}...`;
    return kept.map((text) => ({ text, bold: true }));
  };

  // Greedy fill by block. A page that is not the last keeps one line for the "continued" note.
  const queue = bodyGroups(c, cols, messages);
  const pages: PrintLine[][] = [];
  let page: PrintLine[] = [...head];
  let hasContent = false;
  const flush = (more: boolean) => {
    pages.push(more ? [...page, next] : page);
    page = [...head, ...marker()];
    hasContent = false;
  };
  while (queue.length > 0) {
    const group = queue.shift() as PrintLine[];
    const last = queue.length === 0;
    const need = group.length + (last ? 0 : 1);
    if (page.length + need <= maxLines) {
      page.push(...group);
      hasContent = true;
    } else if (hasContent) {
      queue.unshift(group);
      flush(true);
    } else {
      // A block longer than an empty label: split it by lines (the only case a dose can split).
      const room = Math.max(1, maxLines - page.length - 1);
      page.push(...group.slice(0, room));
      const rest = group.slice(room);
      if (rest.length > 0) queue.unshift(rest);
      flush(true);
    }
  }
  pages.push(page);
  return pages;
}

/** Plain-text preview of a label: each page boxed at its real column width. */
export function formatLabelText(
  doc: LabelDocument,
  size: LabelSize,
  messages: PrintMessages = EN_MESSAGES,
): string {
  const { cols } = LABEL_SPECS[size];
  const pages = paginateLabel(doc, size, messages);
  const out: string[] = [];
  pages.forEach((page, idx) => {
    const title = ` ${size} mm  ${String(idx + 1)}/${String(pages.length)} `;
    out.push(`+${title.padEnd(cols, '-')}+`);
    for (const l of page) out.push(`|${l.text.padEnd(cols, ' ')}|`);
    out.push(`+${'-'.repeat(cols)}+`);
  });
  return `${out.join('\n')}\n`;
}

export interface LabelEscPosOptions {
  messages?: PrintMessages;
  /**
   * How a label ends. `form-feed` (default) advances label-mode printers to the next gap;
   * `cut` partial-cuts, for 80 mm dual-mode printers that print label stock (PLAN §9.6).
   */
  end?: 'form-feed' | 'cut';
}

/** ESC/POS bytes for one label (all its pages). Font B, tight line spacing, ASCII-safe. */
export function formatEscPosLabel(
  doc: LabelDocument,
  size: LabelSize,
  opts: LabelEscPosOptions = {},
): Uint8Array {
  const { lineDots } = LABEL_SPECS[size];
  const b = new EscPosBuilder();
  for (const page of paginateLabel(doc, size, opts.messages)) {
    b.init().font('B').lineSpacing(lineDots);
    for (const l of page) b.line(l.text, { bold: l.bold === true });
    if (opts.end === 'cut') b.feed(1).cut();
    else b.formFeed();
  }
  return b.build();
}

/** ESC/POS bytes for several labels, in order (one print job). */
export function formatEscPosLabels(
  docs: readonly LabelDocument[],
  size: LabelSize,
  opts: LabelEscPosOptions = {},
): Uint8Array {
  const parts = docs.map((d) => formatEscPosLabel(d, size, opts));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function labelSectionHtml(
  doc: LabelDocument,
  messages: PrintMessages,
  index: number,
  total: number,
): string {
  const c = buildLabelContent(doc, messages);
  const addr = c.identity.addressLines.map((l) => `<div>${escapeHtml(l)}</div>`).join('');
  const tin = c.identity.tin
    ? `<div data-field="tin">${escapeHtml(messages.receipt.tin)}: ${escapeHtml(c.identity.tin)}</div>`
    : '';
  const stampHtml = c.stamp
    ? `<div class="stamp" data-field="test-stamp">${escapeHtml(c.stamp)}</div>`
    : '';
  const patient = c.patient
    ? `<div data-field="patient">${escapeHtml(messages.label.patient)}: ${escapeHtml(c.patient)}</div>`
    : '';
  const generic = c.genericName
    ? `<div data-field="generic">(${escapeHtml(c.genericName)})</div>`
    : '';
  const warnings = c.warnings
    .map((w) => `<div class="warn" data-field="warning">! ${escapeHtml(w)}</div>`)
    .join('');
  return `<section class="label" data-label="${String(index + 1)}/${String(total)}">
<header>${stampHtml}
<div class="name" data-field="pharmacy-name">${escapeHtml(c.identity.name.toUpperCase())}</div>
<div class="addr" data-field="pharmacy-address">${addr}</div>${tin}
</header>
${patient}
<div class="drug" data-field="drug">${escapeHtml(c.itemName)}</div>${generic}
<div class="facts" data-field="facts">${escapeHtml(messages.label.qty)}: ${escapeHtml(c.qtyText)} | ${escapeHtml(c.dateText)} | ${escapeHtml(messages.label.dispensedBy)}: <span data-field="initials">${escapeHtml(c.initials ?? '____')}</span></div>
<div class="dose" data-field="instructions">${escapeHtml(c.instructions)}</div>
${warnings}
</section>`;
}

/**
 * Printable HTML for browser-print (the fallback when no ESC/POS path exists, and the source for
 * "Save as PDF" in the print dialog). One `.label` per sheet at the real stock size. The label is
 * never clipped: a long dose flows onto the next sheet instead of being cut off.
 */
export function formatLabelsHtml(
  docs: readonly LabelDocument[],
  size: LabelSize,
  messages: PrintMessages = EN_MESSAGES,
): string {
  const spec = LABEL_SPECS[size];
  const base = size === '50x30' ? 6.5 : 8;
  const title = docs[0]?.receiptNumber ? `Labels ${docs[0].receiptNumber}` : 'Labels';
  return `<!doctype html>
<html lang="${escapeHtml(messages.locale)}">
<head>
<meta charset="utf-8" />
${watermarkMeta(docs[0]?.watermark)}<title>${escapeHtml(title)}</title>
<style>
  @page { size: ${String(spec.widthMm)}mm ${String(spec.heightMm)}mm; margin: 0; }
  html, body { margin: 0; padding: 0; color: #000; background: #fff; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: ${String(base)}pt; line-height: 1.15; }
  .label { box-sizing: border-box; width: ${String(spec.widthMm)}mm; min-height: ${String(spec.heightMm)}mm; padding: 1.5mm 2mm; page-break-after: always; break-after: page; overflow: visible; }
  .label:last-child { page-break-after: auto; break-after: auto; }
  .label header { border-bottom: 0.2mm solid #000; margin-bottom: 0.6mm; padding-bottom: 0.4mm; }
  .name { font-weight: 700; font-size: ${String(base + 0.5)}pt; }
  .drug { font-weight: 700; font-size: ${String(base + 1)}pt; }
  .dose { font-weight: 700; font-size: ${String(base + 0.5)}pt; margin: 0.5mm 0; }
  .facts { margin-top: 0.3mm; }
  .warn { font-size: ${String(base - 0.5)}pt; }${docs.some((d) => presentOrNull(d.stamp)) ? '\n  .stamp { font-weight: 700; text-align: center; border: 0.3mm solid #000; margin-bottom: 0.5mm; }' : ''}
</style>
</head>
<body>
${docs.map((d, i) => labelSectionHtml(d, messages, i, docs.length)).join('\n')}
</body>
</html>`;
}
