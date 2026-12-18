import {
  CLOUD_HEADER_FIELDS,
  type CloudHeaderField,
  type CloudInvoiceHeader,
  type CloudInvoiceLine,
  type CloudLineField,
  type CloudMatchLine,
  type CloudMatchPick,
} from '@dawa/cloud-reading';
import { extractJsonObject } from './provider.js';
import type { InvoicePage } from './sanity.js';

/**
 * Cloud reading Max (ADR-040): two more steps after the normal read of an invoice page.
 *
 * 1. Review: the same model (or the other one) gets the photo and the first read, and returns the
 *    page corrected, with a short reason for each change. Every value it changed is shown amber,
 *    with the reason, so staff confirm it; nothing is filled in silently.
 * 2. Match (a separate, text-only call from the app): for each line the app's own product search
 *    could not settle, the model picks one of at most five of the pharmacy's own products, or none.
 *    It answers with a product id from the list, never a name, so it cannot invent a product.
 */

export const REVIEW_PROMPT_VERSION = 'review1';
export const MATCH_PROMPT_VERSION = 'match1';

/** The review prompt for one page: the instructions, then the first read as JSON. */
export function reviewPromptFor(firstRead: Record<string, unknown>): string {
  return [
    "You are checking another reader's work on this photo of a pharmaceutical supplier invoice from Uganda (amounts in UGX).",
    'Below is what it read, as JSON. Compare it with the photo line by line, column by column.',
    'Correct any value that does not match the photo: description, pack, qty, free_qty, batch, expiry, unit_cost, line_total, and the header (supplier, invoice_number, invoice_date, total).',
    'Add a product line it missed. Remove a line that is not a product line (a header, subtotal or total row).',
    "Copy text exactly as printed. pack is the pack size exactly as printed (for example 10x10, 100's, 100ml); a number followed by 's, such as 30's, means 30 per pack.",
    'Never guess: when the photo cannot be read for a value, leave the first reading as it is and list it in changes with field set to that value\'s name and reason "unclear".',
    'Reply with one JSON object and nothing else: {"page": <the corrected page, in exactly the same JSON shape as the first reading>, "changes": [{"line": <1-based line number in your corrected page, or 0 for a header value>, "field": "<field name>", "reason": "<a few words>"}]}.',
    'When everything is right, return the page unchanged and "changes": [].',
    '',
    'First reading:',
    JSON.stringify(firstRead),
  ].join('\n');
}

export interface ReviewChange {
  line: number;
  field: string;
  reason: string;
}

/** The review's answer: the corrected page and its changes, or null when it is unusable. */
export function parseReview(
  text: string,
): { page: Record<string, unknown>; changes: ReviewChange[] } | null {
  const obj = extractJsonObject(text);
  if (!obj) return null;
  const page = obj.page;
  if (!page || typeof page !== 'object' || Array.isArray(page)) return null;
  if (!Array.isArray((page as Record<string, unknown>).lines)) return null;
  const changes: ReviewChange[] = [];
  if (Array.isArray(obj.changes)) {
    for (const c of obj.changes.slice(0, 200)) {
      if (!c || typeof c !== 'object') continue;
      const r = c as Record<string, unknown>;
      const field = typeof r.field === 'string' ? r.field.slice(0, 40) : '';
      const header = HEADER_FIELD_OF[field.toLowerCase()] !== undefined;
      const line = typeof r.line === 'number' ? Math.trunc(r.line) : Number(r.line);
      if (!header && (!Number.isFinite(line) || line < 1)) continue;
      changes.push({
        line: header ? 0 : line,
        field,
        reason: typeof r.reason === 'string' ? clean(r.reason, 120) : '',
      });
    }
  }
  return { page: page as Record<string, unknown>, changes };
}

const FIELDS: readonly CloudLineField[] = [
  'description',
  'packText',
  'qty',
  'freeQty',
  'batchNo',
  'expiryDate',
  'unitCost',
  'lineTotal',
];

/** The reviewer's field names (the read's JSON keys) to the app's. */
const FIELD_OF: Record<string, CloudLineField> = {
  description: 'description',
  pack: 'packText',
  packtext: 'packText',
  qty: 'qty',
  quantity: 'qty',
  free_qty: 'freeQty',
  freeqty: 'freeQty',
  batch: 'batchNo',
  batchno: 'batchNo',
  batch_no: 'batchNo',
  expiry: 'expiryDate',
  expirydate: 'expiryDate',
  unit_cost: 'unitCost',
  unitcost: 'unitCost',
  line_total: 'lineTotal',
  linetotal: 'lineTotal',
};

/** The reviewer's names for header values (the read's JSON keys) to the app's. */
const HEADER_FIELD_OF: Record<string, CloudHeaderField> = {
  supplier: 'supplier',
  invoice_number: 'invoiceNo',
  invoicenumber: 'invoiceNo',
  invoice_no: 'invoiceNo',
  invoiceno: 'invoiceNo',
  invoice_date: 'invoiceDate',
  invoicedate: 'invoiceDate',
  date: 'invoiceDate',
  total: 'total',
  invoice_total: 'total',
};

const HEADER_LABEL: Record<CloudHeaderField, string> = {
  supplier: 'supplier',
  invoiceNo: 'invoice number',
  invoiceDate: 'invoice date',
  total: 'invoice total',
};

/**
 * Header values the check changed or called unclear, each marked uncertain with what changed and
 * why. A total the check changed is always flagged: otherwise a total "corrected" to the sum of
 * the lines would look as if it matched them.
 */
export function reviewHeader(
  first: CloudInvoiceHeader,
  reviewed: CloudInvoiceHeader,
  changes: readonly ReviewChange[],
): { header: CloudInvoiceHeader; changed: number } {
  const uncertain = new Set<CloudHeaderField>();
  const why: string[] = [];
  const reasonOf = (f: CloudHeaderField): string | undefined =>
    changes.find((c) => c.line === 0 && HEADER_FIELD_OF[c.field.toLowerCase()] === f)?.reason;
  let changed = 0;
  for (const f of CLOUD_HEADER_FIELDS) {
    const r = reasonOf(f);
    if (reviewed[f] !== first[f]) {
      uncertain.add(f);
      changed++;
      why.push(`${HEADER_LABEL[f]} ${show(first[f])} → ${show(reviewed[f])}${reason(r)}`);
    } else if (r?.toLowerCase() === 'unclear') {
      uncertain.add(f);
      why.push(`${HEADER_LABEL[f]} is unclear on the photo`);
    }
  }
  const header: CloudInvoiceHeader = {
    supplier: reviewed.supplier,
    invoiceNo: reviewed.invoiceNo,
    invoiceDate: reviewed.invoiceDate,
    total: reviewed.total,
  };
  if (uncertain.size > 0) header.uncertain = CLOUD_HEADER_FIELDS.filter((f) => uncertain.has(f));
  if (why.length > 0) header.reviewNotes = why;
  return { header, changed };
}

const LABEL: Record<CloudLineField, string> = {
  description: 'description',
  packText: 'pack',
  qty: 'quantity',
  freeQty: 'free quantity',
  batchNo: 'batch',
  expiryDate: 'expiry',
  unitCost: 'unit cost',
  lineTotal: 'line total',
};

/**
 * The reviewed page, with every value the check changed (compared with the first read, line by
 * line in order) marked uncertain and explained. Values the check called unclear are marked too.
 * Returns how many values changed, for the log.
 */
export function applyReview(
  first: InvoicePage,
  reviewed: InvoicePage,
  changes: readonly ReviewChange[],
): { page: InvoicePage; changed: number; notes: string[] } {
  let changed = 0;
  const notes: string[] = [];
  const reasonFor = (line: number, field: CloudLineField): string | undefined =>
    changes.find((c) => c.line === line && FIELD_OF[c.field.toLowerCase()] === field)?.reason;
  const lines: CloudInvoiceLine[] = reviewed.lines.map((line, i) => {
    const before = first.lines[i];
    const uncertain = new Set<CloudLineField>(line.uncertain);
    const why: string[] = [];
    if (!before) {
      for (const f of FIELDS) uncertain.add(f);
      why.push(reasonFor(i + 1, 'description') ?? 'Added by the check');
      changed++;
    } else {
      for (const f of FIELDS) {
        if (line[f] !== before[f]) {
          uncertain.add(f);
          changed++;
          why.push(
            `${LABEL[f]} ${show(before[f])} → ${show(line[f])}${reason(reasonFor(i + 1, f))}`,
          );
        }
      }
    }
    for (const c of changes) {
      const f = FIELD_OF[c.field.toLowerCase()];
      if (c.line === i + 1 && f && c.reason.toLowerCase() === 'unclear' && !uncertain.has(f)) {
        uncertain.add(f);
        why.push(`${LABEL[f]} is unclear on the photo`);
      }
    }
    const out: CloudInvoiceLine = { ...line, uncertain: FIELDS.filter((f) => uncertain.has(f)) };
    if (why.length > 0) out.reviewNotes = why;
    return out;
  });
  if (reviewed.lines.length < first.lines.length) {
    const gone = first.lines.length - reviewed.lines.length;
    notes.push(
      `The check removed ${String(gone)} line${gone === 1 ? '' : 's'} that ${gone === 1 ? 'was' : 'were'} not a product line. Make sure nothing is missing.`,
    );
  }
  const checkedHeader = reviewHeader(first.header, reviewed.header, changes);
  changed += checkedHeader.changed;
  return { page: { header: checkedHeader.header, lines }, changed, notes };
}

const show = (v: unknown): string => (v === null || v === '' ? '(none)' : `"${String(v)}"`);
const reason = (r: string | undefined): string => (r ? ` (${r})` : '');

/** Keeps text to one short line of plain characters. */
export function clean(s: string, max: number): string {
  return Array.from(s, (ch) => {
    const c = ch.charCodeAt(0);
    return c < 32 || c === 127 ? ' ' : ch;
  })
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** The match prompt: the lines and their candidates as JSON, with ids the model must answer with. */
export function matchPromptFor(lines: readonly CloudMatchLine[]): string {
  return [
    "Each item below is one line of a pharmacy's supplier invoice, as read from the photo, with up to five products from that pharmacy's own list.",
    'For each line, pick the product that is the same medicine or item: same active ingredient or brand, same strength, same form. A different pack size of the same product is still the same product.',
    "If none of the candidates is the same product, answer null. Never pick a product that only looks similar (a different strength, form or ingredient), and never answer with anything but an id from that line's own candidates.",
    'Reply with one JSON object and nothing else: {"picks": [{"line": <the line number>, "pick": "<candidate id>" or null, "reason": "<a few words>"}]}, one entry per line.',
    '',
    JSON.stringify({ lines }),
  ].join('\n');
}

/**
 * The model's picks, checked against what was asked: a pick that is not one of that line's own
 * candidates becomes "none", and a line the model left out gets no pick at all.
 */
export function parseMatch(
  text: string,
  lines: readonly CloudMatchLine[],
): CloudMatchPick[] | null {
  const obj = extractJsonObject(text);
  if (!obj || !Array.isArray(obj.picks)) return null;
  const byLine = new Map(lines.map((l) => [l.line, l]));
  const out: CloudMatchPick[] = [];
  const seen = new Set<number>();
  for (const p of obj.picks) {
    if (!p || typeof p !== 'object') continue;
    const r = p as Record<string, unknown>;
    const lineNo = typeof r.line === 'number' ? r.line : Number(r.line);
    const line = byLine.get(lineNo);
    if (!line || seen.has(lineNo)) continue;
    seen.add(lineNo);
    const id = typeof r.pick === 'string' ? r.pick : null;
    const known = id !== null && line.candidates.some((c) => c.id === id);
    out.push({
      line: lineNo,
      pick: known ? id : null,
      reason:
        id !== null && !known
          ? 'The answer was not one of the products offered.'
          : typeof r.reason === 'string'
            ? clean(r.reason, 120)
            : '',
    });
  }
  return out;
}
