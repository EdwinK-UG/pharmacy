import {
  CLOUD_HEADER_FIELDS,
  type CloudField,
  type CloudHeaderField,
  type CloudInvoiceHeader,
  type CloudInvoiceLine,
  type CloudLineField,
} from '@dawa/cloud-reading';

/**
 * Turns what the model said into the app's shape and decides what staff must check. The model is
 * never trusted for a field it did not clearly read: anything odd is `uncertain`, shown amber in
 * the app and never filled in silently (PLAN §5.1 step 4).
 */

const CONF_OK = 0.95;
const CONF_ONE_PHOTO_NOTE = 0.9;
const CONF_CHECK = 0.5;

export function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const cleaned = v.replace(/UGX|USH|\/=|,|\s/gi, '');
  if (cleaned === '' || !/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  return Number(cleaned);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
}

/** YYYY-MM from a model value; also accepts a full date. Null when it is not a real month. */
export function parseYearMonth(v: unknown): string | null {
  const s = str(v);
  const m = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(s);
  if (!m) return null;
  const month = Number(m[2]);
  return month >= 1 && month <= 12 ? `${m[1] as string}-${m[2] as string}` : null;
}

export function parseIsoDate(v: unknown): string | null {
  const s = str(v);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s ? s : null;
}

/** Batch numbers are printed in capitals; strip a label the model copied along with the value. */
export function cleanBatch(v: unknown): string {
  let s = str(v).toUpperCase().replace(/\s+/g, ' ');
  s = s.replace(/^(BATCH\s*NO\.?|BATCH|B\.?\s*NO\.?|LOT\s*NO\.?|LOT)\s*[:.-]?\s*/, '');
  return s.trim();
}

function monthIndex(ym: string): number {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  return y * 12 + (m - 1);
}

/** A batch worth showing without a warning: 3..25 characters, letters/digits and . - / _ only. */
function batchLooksPlausible(batch: string): boolean {
  if (batch.length < 3 || batch.length > 25) return false;
  if (!/^[A-Z0-9][A-Z0-9 ./\-_]*$/.test(batch)) return false;
  // A pure 13-14 digit number is a GTIN, a 20+ digit one is a serial: never a batch.
  if (/^\d{13,}$/.test(batch)) return false;
  // A date is not a batch.
  if (/^\d{1,2}[./-]\d{2,4}$/.test(batch) || /^\d{4}-\d{2}(-\d{2})?$/.test(batch)) return false;
  return true;
}

function expiryPlausible(ym: string, nowMs: number): boolean {
  const now = new Date(nowMs);
  const nowIdx = now.getUTCFullYear() * 12 + now.getUTCMonth();
  const idx = monthIndex(ym);
  // Up to 18 months past (old stock being received is itself worth a look, but not unreadable),
  // up to 10 years ahead.
  return idx >= nowIdx - 18 && idx <= nowIdx + 120;
}

function field<T>(value: T | null, confidence: number, uncertain: boolean): CloudField<T> {
  return {
    value,
    confidence: value === null ? 0 : confidence,
    uncertain: value === null ? false : uncertain,
  };
}

export interface PackPhotoRead {
  batch: string | null;
  expiry: string | null;
  mfg: string | null;
}

/** One model answer for one pack photo, normalised. Null fields stay null. */
export function normalizePackAnswer(raw: Record<string, unknown>): PackPhotoRead {
  const batch = cleanBatch(raw.batch);
  return {
    batch: batch === '' ? null : batch,
    expiry: parseYearMonth(raw.expiry),
    mfg: parseYearMonth(raw.mfg),
  };
}

export interface PackMerged {
  batch: CloudField<string>;
  expiry: CloudField<string>;
  mfg: CloudField<string>;
  notes: string[];
}

function mergeField<T extends string>(
  values: (T | null)[],
  photos: number,
  label: string,
  notes: string[],
  plausible: (v: T) => boolean,
): CloudField<T> {
  const seen = values.filter((v): v is T => v !== null);
  if (seen.length === 0) return field<T>(null, 0, false);
  const distinct = [...new Set(seen)];
  const first = distinct[0] as T;
  if (distinct.length > 1) {
    notes.push(
      `The photos disagree on the ${label}: ${distinct.join(' / ')}. Check it on the pack.`,
    );
    return field(first, CONF_CHECK, true);
  }
  if (!plausible(first)) {
    notes.push(`The ${label} "${first}" looks unusual. Check it on the pack.`);
    return field(first, CONF_CHECK, true);
  }
  // Two or more photos agree: the strongest signal this reader can give.
  return field(first, seen.length >= 2 ? 0.98 : photos > 1 ? CONF_ONE_PHOTO_NOTE : CONF_OK, false);
}

export function mergePackReads(reads: PackPhotoRead[], nowMs: number): PackMerged {
  const notes: string[] = [];
  const n = reads.length;
  const batch = mergeField(
    reads.map((r) => r.batch),
    n,
    'batch',
    notes,
    batchLooksPlausible,
  );
  const expiry = mergeField(
    reads.map((r) => r.expiry),
    n,
    'expiry',
    notes,
    (v) => expiryPlausible(v, nowMs),
  );
  const mfg = mergeField(
    reads.map((r) => r.mfg),
    n,
    'manufacturing date',
    notes,
    (v) => {
      const idx = monthIndex(v);
      const now = new Date(nowMs);
      return idx <= now.getUTCFullYear() * 12 + now.getUTCMonth() + 1;
    },
  );
  // The manufacturing date must come before the expiry; if not, one of them was misread.
  if (batch.value !== null && expiry.value !== null && mfg.value !== null) {
    if (monthIndex(mfg.value) >= monthIndex(expiry.value)) {
      notes.push('The manufacturing date is not before the expiry. Check both on the pack.');
      expiry.uncertain = true;
      expiry.confidence = Math.min(expiry.confidence, CONF_CHECK);
      mfg.uncertain = true;
      mfg.confidence = Math.min(mfg.confidence, CONF_CHECK);
    }
  } else if (
    expiry.value !== null &&
    mfg.value !== null &&
    monthIndex(mfg.value) >= monthIndex(expiry.value)
  ) {
    notes.push('The manufacturing date is not before the expiry. Check both on the pack.');
    expiry.uncertain = true;
    expiry.confidence = Math.min(expiry.confidence, CONF_CHECK);
    mfg.uncertain = true;
    mfg.confidence = Math.min(mfg.confidence, CONF_CHECK);
  }
  return { batch, expiry, mfg, notes };
}

// ---------------------------------------------------------------- invoices

export interface InvoicePage {
  /** `uncertain` and `reviewNotes` are set only by the cloud reading Max check. */
  header: CloudInvoiceHeader;
  lines: CloudInvoiceLine[];
}

/** Largest gap between qty x price and the amount that is still "the same" (rounding of the price). */
function arithmeticOk(qty: number, unit: number, amount: number): boolean {
  const gap = Math.abs(qty * unit - amount);
  return gap <= Math.max(1, qty * 0.5);
}

export function normalizeInvoicePage(raw: Record<string, unknown>, nowMs: number): InvoicePage {
  const total = toNumber(raw.total);
  const header = {
    supplier: str(raw.supplier),
    invoiceNo: str(raw.invoice_number),
    invoiceDate: parseIsoDate(raw.invoice_date),
    total: total === null ? null : Math.round(total),
  };
  const rows = Array.isArray(raw.lines) ? (raw.lines as unknown[]) : [];
  const lines: CloudInvoiceLine[] = [];
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue;
    const r = row as Record<string, unknown>;
    const description = str(r.description);
    const qtyN = toNumber(r.qty);
    const unitN = toNumber(r.unit_price);
    const amountN = toNumber(r.amount);
    // A row with no description and no numbers is noise, not an item.
    if (description === '' && qtyN === null && amountN === null) continue;
    const uncertain: CloudLineField[] = [];
    const qty = qtyN ?? 0;
    const unitCost = unitN === null ? 0 : Math.round(unitN);
    const lineTotal = amountN === null ? 0 : Math.round(amountN);
    if (description === '') uncertain.push('description');
    if (qtyN === null || qty <= 0) uncertain.push('qty');
    if (unitN === null) uncertain.push('unitCost');
    if (amountN === null) uncertain.push('lineTotal');
    const free = toNumber(r.free_qty);
    const freeQty = free !== null && free > 0 ? free : 0;
    let arithmetic: 'ok' | 'mismatch' = 'ok';
    if (qtyN !== null && unitN !== null && amountN !== null) {
      if (!arithmeticOk(qty, unitN, amountN)) {
        arithmetic = 'mismatch';
        for (const f of ['qty', 'unitCost', 'lineTotal'] as const) {
          if (!uncertain.includes(f)) uncertain.push(f);
        }
      }
    } else {
      arithmetic = 'mismatch';
    }
    const batchNo = cleanBatch(r.batch);
    if (batchNo !== '' && !batchLooksPlausible(batchNo)) uncertain.push('batchNo');
    // A "batch" that is really one of this row's own numbers was read from the wrong column.
    if (batchNo !== '' && [qtyN, unitN, amountN].some((n) => n !== null && String(n) === batchNo)) {
      if (!uncertain.includes('batchNo')) uncertain.push('batchNo');
    }
    const rawExpiry = str(r.expiry);
    const expiryDate = parseYearMonth(r.expiry);
    if (rawExpiry !== '' && expiryDate === null) uncertain.push('expiryDate');
    if (expiryDate !== null && !expiryPlausible(expiryDate, nowMs)) uncertain.push('expiryDate');
    lines.push({
      description,
      packText: str(r.pack),
      qty,
      freeQty,
      batchNo,
      expiryDate,
      unitCost,
      lineTotal,
      arithmetic,
      uncertain,
    });
  }
  return { header, lines };
}

/** Pages in order: the header's first non-empty values, the LAST total, all lines in sequence. */
export function mergeInvoicePages(pages: InvoicePage[]): {
  header: CloudInvoiceHeader;
  lines: CloudInvoiceLine[];
  totalMatches: boolean | null;
  notes: string[];
} {
  const header: CloudInvoiceHeader = {
    supplier: '',
    invoiceNo: '',
    invoiceDate: null,
    total: null,
  };
  const lines: CloudInvoiceLine[] = [];
  const uncertain = new Set<CloudHeaderField>();
  const reviewNotes: string[] = [];
  pages.forEach((p, i) => {
    for (const f of p.header.uncertain ?? []) uncertain.add(f);
    for (const n of p.header.reviewNotes ?? []) {
      reviewNotes.push(pages.length > 1 ? `Page ${String(i + 1)}: ${n}` : n);
    }
  });
  for (const p of pages) {
    if (header.supplier === '' && p.header.supplier !== '') header.supplier = p.header.supplier;
    if (header.invoiceNo === '' && p.header.invoiceNo !== '') header.invoiceNo = p.header.invoiceNo;
    if (header.invoiceDate === null && p.header.invoiceDate !== null)
      header.invoiceDate = p.header.invoiceDate;
    if (p.header.total !== null) header.total = p.header.total;
    lines.push(...p.lines);
  }
  if (uncertain.size > 0) header.uncertain = CLOUD_HEADER_FIELDS.filter((f) => uncertain.has(f));
  if (reviewNotes.length > 0) header.reviewNotes = reviewNotes;
  const notes: string[] = [];
  let totalMatches: boolean | null = null;
  if (header.total !== null && lines.length > 0) {
    const sum = lines.reduce((s, l) => s + l.lineTotal, 0);
    totalMatches = Math.abs(sum - header.total) <= Math.max(2, lines.length);
    if (!totalMatches) {
      notes.push(
        `The lines add up to ${String(sum)} but the invoice total reads ${String(header.total)}. A line may be missing or misread (or the total includes VAT or a discount).`,
      );
    }
  }
  return { header, lines, totalMatches, notes };
}
