/**
 * Pure pieces of the cloud-reader A/B eval (its Claude CLI, scripts/reader-ab-eval.mjs, was removed when the reader moved to Gemini and DeepSeek): truth loading and
 * selection, line alignment, field scoring, aggregation, the cluster bootstrap and the
 * non-inferiority verdict. No network, no file writes, no invoice content in anything it returns
 * except `scorePage().debug`, which the CLI writes only when `--debug-file` is given.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

// ------------------------------------------------------------------ constants (pre-registered)

/** Sonnet 5.5, USD per million tokens. Batch calls cost half. */
export const RATES = { inputPerM: 2, outputPerM: 10, batchFactor: 0.5 };
export const BOOTSTRAP_RESAMPLES = 10_000;
export const BOOTSTRAP_SEED = 20261204;
/** Percentage points: an arm passes when the UPPER bound of its 95% CI of (arm - A) is below this. */
export const NON_INFERIORITY_MARGIN_PP = 0.5;
/** Supplier passes when the shorter name's tokens (legal suffixes dropped) are this far inside the longer. */
export const SUPPLIER_CONTAINMENT_THRESHOLD = 0.8;
export const DEFAULT_DESCRIPTION_THRESHOLD = 0.8;
/** Below this a predicted line is not the same line as a truth line, whatever the order. */
/** An arm is flagged when its pack is empty on more than this share of lines that have one. */
export const PACK_DROPPED_WARN_PCT = 90;
export const ALIGN_MIN_SCORE = 0.4;

export const ARMS = {
  A: { format: 'json', thinking: 'adaptive' },
  B: { format: 'compact', thinking: 'adaptive' },
  C: { format: 'compact', thinking: 'disabled' },
};

/** Per-line fields. `batch_lenient` (case/space-insensitive batch) is reported, not gated. */
export const FIELDS = [
  'description',
  'pack',
  'qty',
  'free_qty',
  'batch',
  'batch_lenient',
  'expiry',
  'unit_price',
  'amount',
];
/** Per-invoice header fields, taken from the pages' merge exactly as the app does. */
export const HEADER_FIELDS = ['supplier', 'invoice_number', 'invoice_date', 'total'];
/** The cells that make up "overall" (batch counted once, exact; the header is separate). */
const OVERALL_FIELDS = [
  'description',
  'pack',
  'qty',
  'free_qty',
  'batch',
  'expiry',
  'unit_price',
  'amount',
];
/**
 * Metrics that decide PASS/FAIL. Not gated, reported only: batch_lenient, parse_failure, refusal,
 * pages_not_fully_correct. Every gated rate has the SAME denominator in every arm (all truth
 * cells / truth lines / calls), so an arm cannot look better by failing on hard pages.
 */
export const GATING = [
  ...OVERALL_FIELDS,
  ...HEADER_FIELDS,
  'overall',
  'missed_lines',
  'extra_lines',
  'truncation',
];
export const METRICS = [
  ...FIELDS,
  ...HEADER_FIELDS,
  'overall',
  'missed_lines',
  'extra_lines',
  'truncation',
  'parse_failure',
  'refusal',
  'pages_not_fully_correct',
  'pack_dropped',
];

// ------------------------------------------------------------------ truth

export function isScoredStatus(status) {
  const s = String(status ?? '')
    .trim()
    .toLowerCase();
  return s.startsWith('fully transcribed') || s.startsWith('partly transcribed');
}
export const isPartialStatus = (status) =>
  String(status ?? '')
    .trim()
    .toLowerCase()
    .startsWith('partly transcribed');

const FIELD_ALIASES = {
  description: 'description',
  desc: 'description',
  pack: 'pack',
  packtext: 'pack',
  pack_text: 'pack',
  qty: 'qty',
  quantity: 'qty',
  free_qty: 'free_qty',
  freeqty: 'free_qty',
  free: 'free_qty',
  batch: 'batch',
  batchno: 'batch',
  batch_no: 'batch',
  expiry: 'expiry',
  expirydate: 'expiry',
  expiry_date: 'expiry',
  unit_price: 'unit_price',
  unitprice: 'unit_price',
  unitcost: 'unit_price',
  unit_cost: 'unit_price',
  price: 'unit_price',
  amount: 'amount',
  linetotal: 'amount',
  line_total: 'amount',
};

/** The set of fields staff marked uncertain on a truth line (`true` = every field). */
export function uncertainFields(line) {
  const u = line?.uncertain;
  if (u === true) return new Set(FIELDS);
  const out = new Set();
  if (Array.isArray(u)) {
    for (const f of u) {
      const key = FIELD_ALIASES[String(f).toLowerCase()];
      if (key) out.add(key);
    }
  } else if (u && typeof u === 'object') {
    for (const [f, v] of Object.entries(u)) {
      const key = FIELD_ALIASES[String(f).toLowerCase()];
      if (key && v) out.add(key);
    }
  }
  if (out.has('batch')) out.add('batch_lenient');
  return out;
}

/**
 * The truth's `images` as a plain list of relative paths in page order, or `{ error }` when the
 * list cannot be put in order without guessing (the invoice is then unscorable, never realigned
 * silently). An entry is a string or an object `{ file, page, role }`; an object whose `role`
 * starts with "duplicate" is skipped. Rules, after the duplicates are gone:
 * - a malformed entry (not a string, or an object without a `file`, or a `page` that is not an
 *   integer) is an error;
 * - one image: fine, whatever `page` says;
 * - several images, all plain strings: their order is the page order;
 * - several images with any object: EVERY entry needs a `page`, the pages must be distinct and
 *   exactly 1..n (or 0..n-1), and the list is ordered by them.
 * Line `page` numbers then count in the returned list.
 */
export function normalizeTruthImages(images) {
  if (!Array.isArray(images)) return { error: 'malformed' };
  const entries = [];
  for (const img of images) {
    if (typeof img === 'string') {
      if (img.trim() === '') return { error: 'malformed' };
      entries.push({ file: img, page: null, plain: true });
      continue;
    }
    if (!img || typeof img !== 'object' || typeof img.file !== 'string' || img.file.trim() === '') {
      return { error: 'malformed' };
    }
    const role = String(img.role ?? '')
      .trim()
      .toLowerCase();
    let page = null;
    if (img.page !== null && img.page !== undefined) {
      page = typeof img.page === 'number' ? img.page : Number.NaN;
      if (!Number.isInteger(page)) return { error: 'malformed' };
    }
    if (role.startsWith('duplicate')) continue;
    entries.push({ file: img.file, page, plain: false });
  }
  if (entries.length === 0) return { error: 'no_images' };
  if (entries.length === 1) return { files: [entries[0].file] };
  if (entries.every((e) => e.plain)) return { files: entries.map((e) => e.file) };
  if (entries.some((e) => e.page === null)) return { error: 'missing_page' };
  const pages = entries.map((e) => e.page).sort((x, y) => x - y);
  const from = pages[0];
  const consecutive = pages.every((p, i) => p === from + i);
  if (!consecutive || (from !== 0 && from !== 1)) return { error: 'bad_pages' };
  return { files: [...entries].sort((x, y) => x.page - y.page).map((e) => e.file) };
}

/** `rel` under `root` as an absolute path, or null if it is empty, absolute or climbs out of `root`. */
export function resolveImagePath(root, rel) {
  if (typeof rel !== 'string' || rel.trim() === '' || isAbsolute(rel)) return null;
  const full = resolve(root, rel);
  const up = relative(root, full);
  return up === '' || up.startsWith('..') || isAbsolute(up) ? null : full;
}

/** Reads every `*.json` of a folder (sorted). Errors name the index, never the file. */
export function loadTruthDir(dir, limit = null) {
  const names = readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.json'))
    .sort();
  const out = [];
  const skipped = {};
  let unreadable = 0;
  // Counts of invoices whose truth header cannot be scored, or looks wrong (never the values).
  const headerUnscorable = { invoice_date: 0, total: 0 };
  const headerWarnings = { date_year_out_of_range: 0, date_yymmdd_like: 0 };
  for (const name of names) {
    let t;
    try {
      t = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch {
      unreadable++;
      continue;
    }
    if (!t || typeof t !== 'object' || !Array.isArray(t.images) || !Array.isArray(t.line_items)) {
      unreadable++;
      continue;
    }
    if (!isScoredStatus(t.line_items_status)) {
      const k =
        String(t.line_items_status ?? 'missing')
          .split(/[\s:(]/)[0]
          ?.toLowerCase() || 'missing';
      skipped[k] = (skipped[k] ?? 0) + 1;
      continue;
    }
    const imgs = normalizeTruthImages(t.images);
    if (imgs.error) {
      skipped.unscorable_images = (skipped.unscorable_images ?? 0) + 1;
      continue;
    }
    const issues = truthDateIssues(t.invoice_date);
    if (issues.unparsed) headerUnscorable.invoice_date++;
    if (issues.year) headerWarnings.date_year_out_of_range++;
    if (issues.yymmdd) headerWarnings.date_yymmdd_like++;
    const hasTotal = t.totals !== null && t.totals !== undefined && t.totals !== '';
    if (hasTotal && truthHeader(t).total === undefined) headerUnscorable.total++;
    out.push({ ...t, images: imgs.files });
    if (limit !== null && out.length >= limit) break;
  }
  return { invoices: out, skipped, unreadable, headerUnscorable, headerWarnings };
}

// ------------------------------------------------------------------ field comparison

const toNum = (v) => {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return v;
  const n = Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : Number.NaN;
};
export const numEq = (a, b) => {
  const x = toNum(a);
  const y = toNum(b);
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) < 1e-9;
};
const batchOf = (v) => (v === null || v === undefined ? '' : String(v)).trim();
export const batchExact = (truth, pred) => batchOf(truth) === batchOf(pred);
const batchLoose = (v) => batchOf(v).toUpperCase().replace(/\s+/g, '');
export const batchLenient = (truth, pred) => batchLoose(truth) === batchLoose(pred);
const monthOf = (v) => (v === null || v === undefined ? '' : String(v).trim().slice(0, 7));
export const expiryEq = (truth, pred) => monthOf(truth) === monthOf(pred);

export function descTokens(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter(Boolean);
}
/** Dice coefficient of the two token multisets, 0..1 (both empty = 1). */
export function descSimilarity(a, b) {
  const ta = descTokens(a);
  const tb = descTokens(b);
  if (ta.length === 0 && tb.length === 0) return 1;
  if (ta.length === 0 || tb.length === 0) return 0;
  const counts = new Map();
  for (const t of ta) counts.set(t, (counts.get(t) ?? 0) + 1);
  let common = 0;
  for (const t of tb) {
    const c = counts.get(t) ?? 0;
    if (c > 0) {
      common++;
      counts.set(t, c - 1);
    }
  }
  return (2 * common) / (ta.length + tb.length);
}

// ------------------------------------------------------------------ alignment

function pairScore(truth, pred) {
  let s = descSimilarity(truth.description, pred.description);
  if (numEq(truth.amount, pred.lineTotal)) s += 0.3;
  if (numEq(truth.qty, pred.qty)) s += 0.2;
  return s;
}

/**
 * Order-preserving alignment of predicted lines to truth lines (a dynamic programme, like
 * sequence alignment): maximises the total pair score, a pair needs at least ALIGN_MIN_SCORE, and
 * a line can be left unmatched on either side at no cost. Returns [[truthIndex, predIndex], ...].
 */
export function alignLines(truthLines, predLines) {
  const n = truthLines.length;
  const m = predLines.length;
  const score = Array.from({ length: n }, (_, i) =>
    Array.from({ length: m }, (_, j) => {
      const s = pairScore(truthLines[i], predLines[j]);
      return s >= ALIGN_MIN_SCORE ? s : -1;
    }),
  );
  const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      let best = Math.max(dp[i - 1][j], dp[i][j - 1]);
      const s = score[i - 1][j - 1];
      if (s >= 0) best = Math.max(best, dp[i - 1][j - 1] + s);
      dp[i][j] = best;
    }
  }
  const pairs = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const s = score[i - 1][j - 1];
    if (s >= 0 && dp[i][j] === dp[i - 1][j - 1] + s) {
      pairs.push([i - 1, j - 1]);
      i--;
      j--;
    } else if (dp[i][j] === dp[i - 1][j]) i--;
    else j--;
  }
  return pairs.reverse();
}

// ------------------------------------------------------------------ scoring one page

const emptyCells = () => Object.fromEntries(FIELDS.map((f) => [f, { e: 0, n: 0 }]));

const pageNumber = (v) => {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  return Number.isInteger(n) ? n : null;
};

/**
 * The truth lines of each image (0-based index -> lines sorted by row_no), plus how many truth
 * lines could not be placed: a missing/odd `page`, or one outside the images. A page counts from
 * 0 only if some line says 0 (null is NOT 0); a single-image invoice puts page-less lines on
 * that image.
 */
export function truthLinesByImage(invoice) {
  const lines = invoice.line_items;
  const pages = lines.map((l) => pageNumber(l.page));
  const zeroBased = pages.some((p) => p === 0);
  const single = invoice.images.length === 1;
  const by = new Map();
  let unscorable = 0;
  lines.forEach((l, k) => {
    let idx = pages[k] === null ? (single ? 0 : null) : pages[k] - (zeroBased ? 0 : 1);
    if (idx === null || idx < 0 || idx >= invoice.images.length) {
      unscorable++;
      return;
    }
    if (!by.has(idx)) by.set(idx, []);
    by.get(idx).push({ line: l, order: k });
  });
  const sorted = new Map();
  for (const [idx, list] of by) {
    const rowNo = (e) =>
      Number.isFinite(Number(e.line.row_no)) && e.line.row_no !== null
        ? Number(e.line.row_no)
        : Infinity;
    list.sort((x, y) => rowNo(x) - rowNo(y) || x.order - y.order);
    sorted.set(
      idx,
      list.map((e) => e.line),
    );
  }
  return { by: sorted, unscorable };
}

// ------------------------------------------------------------------ header

const textOf = (v) => (v === null || v === undefined ? '' : String(v).trim());

const MONTHS = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

/**
 * A date as printed on the invoice -> "YYYY-MM-DD", or null when it cannot be read. Uganda is
 * day-first: "05-03-2024" is 5 March. Accepts DD-Mon-YY, DD-Mon-YYYY, D-MM-YYYY, DD.MM.YYYY,
 * DD/MM/YY, "5 March 2024" and ISO; month names in any case, abbreviated or full; a 2-digit year
 * is 20YY. A date that is not a real calendar day is null.
 */
export function parseTruthDate(raw) {
  const text = textOf(raw);
  if (text === '') return null;
  const parts = text
    .replace(/(\d)(st|nd|rd|th)\b/gi, '$1')
    .split(/[\s\-./,]+/)
    .filter(Boolean);
  if (parts.length !== 3) return null;
  const num = (x) => (/^\d{1,4}$/.test(x) ? Number(x) : null);
  const mon = (x) => (/^\d{1,2}$/.test(x) ? Number(x) : (MONTHS[x.toLowerCase()] ?? null));
  let y;
  let m;
  let d;
  if (/^\d{4}$/.test(parts[0])) {
    [y, m, d] = [num(parts[0]), mon(parts[1]), num(parts[2])];
  } else {
    [d, m, y] = [num(parts[0]), mon(parts[1]), num(parts[2])];
    if (y !== null && /^\d{2}$/.test(parts[2])) y += 2000;
    else if (y !== null && !/^\d{4}$/.test(parts[2])) y = null;
  }
  if (y === null || m === null || d === null || m < 1 || m > 12 || d < 1) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    return null;
  }
  return date.toISOString().slice(0, 10);
}

const SUPPLIER_SUFFIXES = new Set(['ltd', 'limited', 'co', 'company', 'u', 'uganda']);

/** Damerau-Levenshtein distance (insert, delete, substitute, swap two neighbours, each 1). */
export function damerauLevenshtein(a, b) {
  const n = a.length;
  const m = b.length;
  const d = Array.from({ length: n + 1 }, (_, i) => {
    const row = new Array(m + 1).fill(0);
    row[0] = i;
    return row;
  });
  for (let j = 0; j <= m; j++) d[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[n][m];
}

/**
 * Two supplier tokens match when they are within 1 edit, or 2 when both are 7+ characters long;
 * a token shorter than 4 characters must match exactly.
 */
export function supplierTokensMatch(x, y) {
  if (x === y) return true;
  // A token shorter than 4 characters ("abc" vs "abd") must match exactly: one edit changes too much.
  if (x.length < 4 || y.length < 4) return false;
  const allowed = Math.min(x.length, y.length) >= 7 ? 2 : 1;
  return damerauLevenshtein(x, y) <= allowed;
}

/**
 * Supplier names match by fuzzy token containment: case and punctuation ignored, common legal
 * suffixes (ltd, limited, co, company, (u), uganda) dropped, tokens compared by
 * supplierTokensMatch (a misprint on the invoice, copied faithfully, differs from the truth's
 * corrected spelling by a letter or a swap), and the shorter token set must be at least
 * SUPPLIER_CONTAINMENT_THRESHOLD inside the longer (the truth often adds an address or a suffix).
 * Each token of the longer name is matched at most once. When the longer name has several tokens,
 * at least 2 must be shared, or half of the longer's.
 */
export function supplierMatches(truth, pred) {
  const tokens = (s) => {
    const all = descTokens(s);
    const kept = all.filter((t) => !SUPPLIER_SUFFIXES.has(t));
    return [...new Set(kept.length > 0 ? kept : all)];
  };
  const a = tokens(truth);
  const b = tokens(pred);
  if (a.length === 0 || b.length === 0) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const used = new Set();
  let inside = 0;
  for (const t of short) {
    // An exact token wins over a near one, so a name is not matched twice to a lookalike.
    let at = long.findIndex((u, i) => !used.has(i) && u === t);
    if (at < 0) at = long.findIndex((u, i) => !used.has(i) && supplierTokensMatch(t, u));
    if (at >= 0) {
      used.add(at);
      inside++;
    }
  }
  if (inside / short.length < SUPPLIER_CONTAINMENT_THRESHOLD) return false;
  // One shared word is not a match for a longer name ("Medical" is inside many names): with more
  // than one token in the longer name, the shared tokens must be 2 or more, or half of the longer.
  return long.length === 1 || inside >= 2 || inside / long.length >= 0.5;
}

/** The plausible range for an invoice year; a date outside it is more likely misread than real. */
export const PLAUSIBLE_YEARS = [2015, 2035];

/**
 * What is wrong with a truth date, for the report (counts only): `unparsed` (present but cannot be
 * read, so the field is not scored), `year` (read, but the year is outside PLAUSIBLE_YEARS), and
 * `yymmdd` (looks like YY-MM-DD: three 2-digit numbers that also read as a plausible year-first date).
 */
export function truthDateIssues(raw) {
  const text = textOf(raw);
  if (text === '') return { unparsed: false, year: false, yymmdd: false };
  const iso = parseTruthDate(text);
  const year =
    iso !== null &&
    (Number(iso.slice(0, 4)) < PLAUSIBLE_YEARS[0] || Number(iso.slice(0, 4)) > PLAUSIBLE_YEARS[1]);
  let yymmdd = false;
  const parts = text.split(/[\s\-./,]+/).filter(Boolean);
  if (parts.length === 3 && parts.every((x) => /^\d{2}$/.test(x))) {
    const [a, b, c] = parts.map(Number);
    const d = new Date(Date.UTC(2000 + a, b - 1, c));
    const real =
      d.getUTCFullYear() === 2000 + a && d.getUTCMonth() === b - 1 && d.getUTCDate() === c;
    yymmdd = real && 2000 + a >= PLAUSIBLE_YEARS[0] && 2000 + a <= PLAUSIBLE_YEARS[1];
  }
  return { unparsed: iso === null, year, yymmdd };
}

/** The truth header values that can be scored (missing ones are left out). */
export function truthHeader(invoice) {
  const h = {};
  if (textOf(invoice.supplier) !== '') h.supplier = textOf(invoice.supplier);
  if (textOf(invoice.invoice_number) !== '') h.invoice_number = textOf(invoice.invoice_number);
  // The truth keeps dates as printed; one that cannot be read is simply not scored.
  const date = parseTruthDate(invoice.invoice_date);
  if (date) h.invoice_date = date;
  const t = invoice.totals;
  const candidates =
    t !== null && typeof t === 'object'
      ? [t.total, t.grand_total, t.invoice_total, t.amount_due, t.gross_total]
      : [t];
  for (const c of candidates) {
    const n = typeof c === 'string' ? Number(c.replace(/,/g, '')) : c;
    if (c !== null && c !== undefined && c !== '' && Number.isFinite(n)) {
      h.total = Math.round(n);
      break;
    }
  }
  return h;
}

/**
 * One page's header against the truth: per scorable field 'match', 'mismatch' or 'empty' (the
 * page gave nothing for it; the app merges pages, so another page may supply it). `pred` is the
 * page's `normalizeInvoicePage().header`, or null when the call gave nothing.
 */
export function pageHeaderStates(
  truthH,
  pred,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- kept so callers need not change
  _options = {},
) {
  const out = {};
  for (const f of Object.keys(truthH)) {
    const v = pred
      ? {
          supplier: pred.supplier,
          invoice_number: pred.invoiceNo,
          invoice_date: pred.invoiceDate,
          total: pred.total,
        }[f]
      : null;
    if (v === null || v === undefined || textOf(v) === '') {
      out[f] = 'empty';
      continue;
    }
    const ok =
      f === 'supplier'
        ? supplierMatches(truthH.supplier, v)
        : f === 'invoice_number'
          ? textOf(v) === truthH.invoice_number
          : f === 'invoice_date'
            ? textOf(v) === truthH.invoice_date
            : numEq(truthH.total, v);
    out[f] = ok ? 'match' : 'mismatch';
  }
  return out;
}

/**
 * The invoice's header result from its pages' states, merged as the app does (the first page
 * with a value wins; for the total, the last). Returns { field: {e, n} } for the scorable fields;
 * a field no page supplied is an error.
 */
export function headerCounts(truthH, statesInPageOrder) {
  const c = Object.fromEntries(HEADER_FIELDS.map((f) => [f, { e: 0, n: 0 }]));
  for (const f of Object.keys(truthH)) {
    const filled = statesInPageOrder.map((s) => s[f]).filter((s) => s && s !== 'empty');
    const chosen = f === 'total' ? filled[filled.length - 1] : filled[0];
    c[f].n = 1;
    if (chosen !== 'match') c[f].e = 1;
  }
  return c;
}

const packKey = (v) => textOf(v).toLowerCase().replace(/\s+/g, '');

/**
 * Scores the lines the app received for one page (`predLines` are `normalizeInvoicePage` lines)
 * against the truth lines of that page. Every non-uncertain truth cell is in the denominator of
 * every arm: a truth line the prediction did not match (or a call that gave nothing usable,
 * `predLines` null) is an ERROR in every field, not a dropped cell. `full`: extra predicted
 * lines count only for a fully transcribed invoice (a partial truth cannot say a line is extra),
 * over that invoice's truth lines.
 */
export function scorePage(
  truthLines,
  predLines,
  { full, descThreshold = DEFAULT_DESCRIPTION_THRESHOLD },
) {
  const cells = emptyCells();
  const pairs = predLines ? alignLines(truthLines, predLines) : [];
  const predOf = new Map(pairs);
  const res = {
    cells,
    truthLines: truthLines.length,
    predLines: predLines ? predLines.length : 0,
    matched: pairs.length,
    missed: truthLines.length - pairs.length,
    extra: full && predLines ? predLines.length - pairs.length : 0,
    extraDen: full ? truthLines.length : 0,
    // Matched lines whose truth has a pack but the answer's pack is empty (a dropped column).
    packDropped: { e: 0, n: 0 },
    pageCorrect: false,
    /** truth index -> { field: boolean (correct) } for the run-to-run noise measure. */
    perLine: new Map(),
    debug: [],
  };
  let allCorrect = predLines !== null && res.missed === 0 && res.extra === 0;
  truthLines.forEach((t, ti) => {
    const skip = uncertainFields(t);
    const p = predOf.has(ti) ? predLines[predOf.get(ti)] : null;
    const ok = p
      ? {
          description: descSimilarity(t.description, p.description) >= descThreshold,
          pack: packKey(t.pack) === packKey(p.packText),
          qty: numEq(t.qty, p.qty),
          free_qty: numEq(t.free_qty, p.freeQty),
          batch: batchExact(t.batch, p.batchNo),
          batch_lenient: batchLenient(t.batch, p.batchNo),
          expiry: expiryEq(t.expiry, p.expiryDate),
          unit_price: numEq(t.unit_price, p.unitCost),
          amount: numEq(t.amount, p.lineTotal),
        }
      : Object.fromEntries(FIELDS.map((f) => [f, false]));
    const line = {};
    for (const f of FIELDS) {
      if (skip.has(f)) continue;
      cells[f].n++;
      if (!ok[f]) cells[f].e++;
      line[f] = ok[f];
      if (f !== 'batch_lenient' && !ok[f]) allCorrect = false;
    }
    if (p && !skip.has('pack') && packKey(t.pack) !== '') {
      res.packDropped.n++;
      if (packKey(p.packText) === '') res.packDropped.e++;
    }
    res.perLine.set(ti, line);
    if (p) res.debug.push({ truthIndex: ti, predIndex: predOf.get(ti), ok, truth: t, pred: p });
  });
  res.pageCorrect = allCorrect;
  return res;
}

/** The additive counts of one model call, in the shape the aggregator wants. */
export function callCounts({ page, status }) {
  // status: 'ok' | 'truncated' | 'parse_failure' | 'refusal'. (An infrastructure failure is never
  // scored: the CLI retries it, and a run that still lacks it is INCOMPLETE.)
  const c = Object.fromEntries(METRICS.map((m) => [m, { e: 0, n: 0 }]));
  for (const f of FIELDS) c[f] = { ...page.cells[f] };
  for (const f of OVERALL_FIELDS) {
    c.overall.e += page.cells[f].e;
    c.overall.n += page.cells[f].n;
  }
  c.missed_lines = { e: page.missed, n: page.truthLines };
  c.extra_lines = { e: page.extra, n: page.extraDen };
  c.truncation = { e: status === 'truncated' ? 1 : 0, n: 1 };
  c.parse_failure = { e: status === 'parse_failure' ? 1 : 0, n: 1 };
  c.refusal = { e: status === 'refusal' ? 1 : 0, n: 1 };
  c.pages_not_fully_correct = { e: page.pageCorrect ? 0 : 1, n: 1 };
  c.pack_dropped = { ...page.packDropped };
  return c;
}

/** Adds the invoice's header counts (from headerCounts) to the counts of one run. */
export function withHeader(counts, header) {
  const out = { ...counts };
  for (const f of HEADER_FIELDS) out[f] = { ...header[f] };
  return out;
}

// ------------------------------------------------------------------ cost

export function callCost({ inputTokens, outputTokens }, batch) {
  const usd = (inputTokens * RATES.inputPerM + outputTokens * RATES.outputPerM) / 1e6;
  return batch ? usd * RATES.batchFactor : usd;
}

// ------------------------------------------------------------------ bootstrap

/** A small seeded generator (mulberry32): the same seed always gives the same resamples. */
export function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const quantile = (sorted, q) => {
  if (sorted.length === 0) return Number.NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
};

/**
 * Cluster bootstrap over invoices. `units[i]` = { a: {e, n}, b: {e, n} }: the invoice's error and
 * cell counts for the reference arm and the other arm, each already averaged over the repeats.
 * Every resample draws whole invoices with replacement, and the SAME invoices for both arms (a
 * paired comparison). The statistic is the pooled error rate of `b` minus that of `a`, in
 * percentage points. Resamples where an arm has no cells are skipped. With `b` omitted it gives
 * the CI of the pooled rate of `a` alone.
 */
export function bootstrapDiff(
  units,
  { resamples = BOOTSTRAP_RESAMPLES, seed = BOOTSTRAP_SEED } = {},
) {
  const k = units.length;
  const pooled = (idx, arm) => {
    let e = 0;
    let n = 0;
    for (const i of idx) {
      const u = units[i][arm];
      if (!u) continue;
      e += u.e;
      n += u.n;
    }
    return n === 0 ? Number.NaN : (100 * e) / n;
  };
  const all = Array.from({ length: k }, (_, i) => i);
  const hasB = units.some((u) => u.b);
  const stat = (idx) => (hasB ? pooled(idx, 'b') - pooled(idx, 'a') : pooled(idx, 'a'));
  const estimate = stat(all);
  if (k === 0) return { estimate, lo: Number.NaN, hi: Number.NaN, invoices: 0, resamples: 0 };
  const rng = makeRng(seed);
  const draws = [];
  const idx = new Array(k);
  for (let r = 0; r < resamples; r++) {
    for (let i = 0; i < k; i++) idx[i] = Math.floor(rng() * k);
    const v = stat(idx);
    if (Number.isFinite(v)) draws.push(v);
  }
  draws.sort((x, y) => x - y);
  return {
    estimate,
    lo: quantile(draws, 0.025),
    hi: quantile(draws, 0.975),
    invoices: k,
    resamples: draws.length,
  };
}

// ------------------------------------------------------------------ aggregation and verdict

/**
 * `runs`: array of { invoice, arm, repeat, counts } (counts from callCounts, SUMMED over the
 * invoice's pages). Returns per-invoice per-arm metric counts averaged over repeats:
 * out[arm][invoice] = { metric: {e, n} }.
 */
export function perInvoiceAverages(runs) {
  const acc = new Map();
  for (const r of runs) {
    const key = `${r.arm}\u0000${r.invoice}`;
    let rec = acc.get(key);
    if (!rec) {
      rec = { arm: r.arm, invoice: r.invoice, repeats: 0, sum: {} };
      for (const m of METRICS) rec.sum[m] = { e: 0, n: 0 };
      acc.set(key, rec);
    }
    rec.repeats++;
    for (const m of METRICS) {
      rec.sum[m].e += r.counts[m].e;
      rec.sum[m].n += r.counts[m].n;
    }
  }
  const out = {};
  for (const rec of acc.values()) {
    out[rec.arm] ??= {};
    out[rec.arm][rec.invoice] = Object.fromEntries(
      METRICS.map((m) => [m, { e: rec.sum[m].e / rec.repeats, n: rec.sum[m].n / rec.repeats }]),
    );
  }
  return out;
}

/** Sums counts of an arm over invoices and gives the plain pooled rate in percent. */
function pooledRate(perInv, metric) {
  let e = 0;
  let n = 0;
  for (const m of Object.values(perInv)) {
    e += m[metric].e;
    n += m[metric].n;
  }
  return { rate: n === 0 ? null : (100 * e) / n, cells: n };
}

/**
 * The pre-registered analysis. `averages` from perInvoiceAverages; `reference` = 'A'. For every
 * other arm and metric: the paired difference (arm - A) in percentage points with its 95% cluster
 * bootstrap CI; PASS needs the upper bound below the margin for every gating metric.
 */
export function analyse(averages, { reference = 'A', margin = NON_INFERIORITY_MARGIN_PP } = {}) {
  const arms = Object.keys(averages);
  const ref = averages[reference];
  const result = {
    reference,
    margin_pp: margin,
    // The upper bound of a two-sided 95% percentile interval is a ONE-SIDED test at alpha = 0.025.
    test: 'non-inferiority, one-sided alpha = 0.025 (upper bound of the two-sided 95% percentile CI)',
    arms: {},
  };
  for (const arm of arms) {
    const rates = {};
    for (const m of METRICS) {
      const { rate, cells } = pooledRate(averages[arm], m);
      rates[m] = { rate_pct: rate, cells };
    }
    const entry = { rates, vs_reference: null, warnings: [] };
    // An arm whose pack column is empty on nearly every line that has a pack in the truth has lost
    // the column (a prompt or parser problem), whatever the other numbers say.
    const dropped = rates.pack_dropped;
    if (dropped.cells > 0 && dropped.rate_pct > PACK_DROPPED_WARN_PCT) {
      entry.warnings.push(
        `pack column empty on ${Math.round(dropped.rate_pct)}% of lines where the truth has a pack`,
      );
    }
    if (arm !== reference && ref) {
      const shared = Object.keys(averages[arm]).filter((i) => ref[i]);
      const metrics = {};
      let pass = true;
      for (const m of METRICS) {
        const units = shared.map((i) => ({ a: ref[i][m], b: averages[arm][i][m] }));
        const ci = bootstrapDiff(units);
        const gating = GATING.includes(m);
        // A metric nobody could score (no cells in either arm) cannot decide the verdict.
        const noData = !Number.isFinite(ci.hi);
        const ok = noData || ci.hi < margin;
        if (gating && !ok) pass = false;
        metrics[m] = {
          diff_pp: round(ci.estimate),
          ci95_pp: [round(ci.lo), round(ci.hi)],
          resamples_used: ci.resamples,
          gating,
          non_inferior: gating && !noData ? ok : null,
          ...(noData ? { no_data: true } : {}),
        };
      }
      entry.vs_reference = {
        invoices: shared.length,
        metrics,
        verdict: shared.length === 0 ? 'NO DATA' : pass ? 'PASS' : 'FAIL',
      };
    }
    result.arms[arm] = entry;
  }
  return result;
}

const round = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);

/**
 * Run-to-run noise: how often two repeats of the SAME arm disagree on whether a truth cell is
 * right. `cellRuns[arm][invoice]` = array (one per repeat) of Map(cellKey -> boolean correct).
 * Returns per arm the pooled disagreement rate in percent over every pair of repeats and cell
 * scored in both, with a cluster bootstrap CI over invoices.
 */
export function runToRunNoise(cellRuns) {
  const out = {};
  for (const [arm, byInv] of Object.entries(cellRuns)) {
    const units = [];
    for (const repeats of Object.values(byInv)) {
      let e = 0;
      let n = 0;
      for (let x = 0; x < repeats.length; x++) {
        for (let y = x + 1; y < repeats.length; y++) {
          for (const [key, vx] of repeats[x]) {
            if (!repeats[y].has(key)) continue;
            n++;
            if (vx !== repeats[y].get(key)) e++;
          }
        }
      }
      if (n > 0) units.push({ a: { e, n } });
    }
    const ci = bootstrapDiff(units);
    out[arm] = {
      disagreement_pct: round(ci.estimate),
      ci95_pct: [round(ci.lo), round(ci.hi)],
      invoices: units.length,
    };
  }
  return out;
}

/** Adds one page's per-cell correctness to a repeat's map (keys are positions, never content). */
export function addCells(map, pageIndex, perLine) {
  for (const [ti, fields] of perLine) {
    for (const [f, ok] of Object.entries(fields)) map.set(`${pageIndex}:${ti}:${f}`, ok);
  }
}

/** A rough, labelled estimate for --dry-run (no call is made). */
export function estimateCost({ calls, linesPerCall, arm, batch }) {
  const IMAGE_TOKENS = 2600; // about 1600 x 1200 px
  const PROMPT_TOKENS = arm.format === 'compact' ? 330 : 230;
  const perLine = arm.format === 'compact' ? 30 : 75;
  const overhead = arm.format === 'compact' ? 40 : 70;
  const thinking = arm.thinking === 'adaptive' ? 300 : 0;
  const inputTokens = calls * (IMAGE_TOKENS + PROMPT_TOKENS);
  const outputTokens = calls * (overhead + linesPerCall * perLine + thinking);
  return { inputTokens, outputTokens, usd: callCost({ inputTokens, outputTokens }, batch) };
}

/**
 * A-vs-A placebo in the same units as the verdict: the reference arm's repeat 0 against its
 * repeat 1 through the same paired cluster bootstrap. It shows how far two runs of the SAME
 * configuration drift apart next to the margin. Null when there are fewer than 2 repeats.
 * `runs`: { invoice, arm, repeat, counts }.
 */
export function placebo(runs, { reference = 'A' } = {}) {
  const by = new Map();
  for (const r of runs) {
    if (r.arm !== reference || r.repeat > 1) continue;
    if (!by.has(r.invoice)) by.set(r.invoice, {});
    by.get(r.invoice)[r.repeat] = r.counts;
  }
  const both = [...by.values()].filter((x) => x[0] && x[1]);
  if (both.length === 0) return null;
  const metrics = {};
  for (const m of METRICS) {
    const ci = bootstrapDiff(both.map((x) => ({ a: x[0][m], b: x[1][m] })));
    metrics[m] = { diff_pp: round(ci.estimate), ci95_pp: [round(ci.lo), round(ci.hi)] };
  }
  return { description: `${reference} repeat 1 minus repeat 0`, invoices: both.length, metrics };
}
