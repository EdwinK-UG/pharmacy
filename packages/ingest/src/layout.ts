import {
  printedExpiry,
  printedBatch,
  receiptFigures,
  readDetails,
  checkedMoney,
  figureTokens,
  priceText,
  quantityText,
} from './printed-rows.js';
import {
  cleanBatchCell,
  expiryNeededRepair,
  normalizeBatchNo,
  normalizeExpiry,
  normalizeInvoiceDate,
  normalizePack,
  normalizeUgx,
  normalizeUgxCell,
  looksLikePackText,
  stripRowSerialsDetailed,
} from './normalizers.js';
import type {
  CellConfidence,
  CellFieldName,
  DraftInvoice,
  DraftInvoiceLine,
  PositionedTextToken,
  MoneyReadIssue,
} from './types.js';

interface TextRow {
  y: number;
  tokens: PositionedTextToken[];
  /** Put together by the drift alignment (not by height): shown amber. */
  moved?: boolean;
}

/** What a column holds. `serial`, `tax` and `ignore` columns are read but never used. */
export type PhotoColumnKey =
  | 'serial'
  | 'description'
  | 'pack'
  | 'batchNo'
  | 'expiryDate'
  | 'invoicedQty'
  | 'unitCostUgx'
  | 'lineTotalUgx'
  | 'tax'
  | 'ignore';

export const PHOTO_COLUMN_KEYS: readonly PhotoColumnKey[] = [
  'serial',
  'description',
  'pack',
  'batchNo',
  'expiryDate',
  'invoicedQty',
  'unitCostUgx',
  'lineTotalUgx',
  'tax',
  'ignore',
];

/** A column as a band of the page width (0..1), so it survives a different photo size. */
export interface PhotoColumn {
  key: PhotoColumnKey;
  xMin: number;
  xMax: number;
}

/**
 * The columns of one supplier's invoice layout, as the photo reader found or the clerk confirmed
 * them. Saved with `supplier.template_saved` (sourceKind `ocr`) and reused for that supplier's
 * next photo (reader improvement 2d).
 */
export interface PhotoColumnLayout {
  version: 1;
  columns: PhotoColumn[];
  /** Where this layout came from in the current read (not stored). */
  source?: 'header' | 'template' | 'carry' | 'override' | 'data';
  /** Width in pixels of the page the columns were measured on (carried columns only, not stored). */
  refWidth?: number;
  /** `refWidth` was itself only the reach of the tokens. */
  refEstimated?: boolean;
}

/** Photos of one invoice within this much of each other's width are the same scale: no stretching. */
const SAME_SCALE = 0.15;

export function serializePhotoLayout(layout: PhotoColumnLayout): string {
  return JSON.stringify({
    version: 1,
    columns: layout.columns.map((c) => ({
      key: c.key,
      xMin: Number(c.xMin.toFixed(4)),
      xMax: Number(c.xMax.toFixed(4)),
    })),
  });
}

/** Reads a stored layout; null for anything else (a CSV column map, a corrupt string). */
export function parsePhotoLayout(json: string | null | undefined): PhotoColumnLayout | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as { version?: unknown; columns?: unknown };
    if (v.version !== 1 || !Array.isArray(v.columns) || v.columns.length < 3) return null;
    const cols: PhotoColumn[] = [];
    for (const raw of v.columns as Array<Record<string, unknown>>) {
      const key = raw['key'];
      const xMin = raw['xMin'];
      const xMax = raw['xMax'];
      if (
        typeof key !== 'string' ||
        !PHOTO_COLUMN_KEYS.includes(key as PhotoColumnKey) ||
        typeof xMin !== 'number' ||
        typeof xMax !== 'number' ||
        !(xMax > xMin)
      ) {
        return null;
      }
      cols.push({ key: key as PhotoColumnKey, xMin, xMax });
    }
    return { version: 1, columns: cols };
  } catch {
    return null;
  }
}

/** Which reader improvements are on (reader improvements 2d and 2e; the others live in the app code). */
export interface ReconstructFlags {
  /** 2d: reuse the supplier's saved layout and carry columns across the pages of one invoice. */
  layoutMemory: boolean;
  /** 2d: flag a row whose qty x rate does not equal its amount. */
  rowCheck: boolean;
  /** 2e: strike-through and tick cleanup of the batch cell. */
  cleanup: boolean;
  /** Extra header words, one flag per group (see `HEADER_EXTRA_WORDS`): description. */
  hdrName: boolean;
  /** ... expiry (expiration, exp. dt). */
  hdrExpiry: boolean;
  /** ... quantity (quan). */
  hdrQty: boolean;
  /** ... rate (PTR, P.T.R.). */
  hdrRate: boolean;
  /**
   * A page with no header row and nothing carried from an earlier page (a continuation page read
   * on its own): find the columns from the rows whose qty x rate = amount (see `inferColumnsFromData`).
   */
  dataColumns: boolean;
  /** Recover quantity and price columns separated by printed table rules. */
  printedRows: boolean;
}

export const NO_RECONSTRUCT_FLAGS: ReconstructFlags = {
  layoutMemory: false,
  rowCheck: false,
  cleanup: false,
  hdrName: false,
  hdrExpiry: false,
  hdrQty: false,
  hdrRate: false,
  dataColumns: false,
  printedRows: false,
};

export interface ReconstructOptions {
  flags?: Partial<ReconstructFlags>;
  /** The supplier's saved layout (used only with `flags.layoutMemory`). */
  template?: PhotoColumnLayout | null;
  /** Columns the clerk set by hand: used whenever given, whatever the flags say. */
  columnOverride?: PhotoColumnLayout | null;
  /** Page width in pixels; estimated from the tokens when missing. */
  pageWidth?: number;
}

export interface ReconstructResult extends DraftInvoice {
  confidences: CellConfidence[];
  /** The columns used (page 1), for "save this layout". */
  layout: PhotoColumnLayout | null;
  /** Per page, how its columns were found. */
  pageLayoutSources: Array<PhotoColumnLayout['source'] | null>;
  /** The supplier's saved layout was tried on a page and did not fit it: the clerk should set the columns. */
  templateRejected: boolean;
  /** Per page: how many rows were considered and how many survived each rule (numbers only). */
  pageStats: PageStats[];
}

/** Counts for one page, for the evaluation's debugging view (no text). */
export interface PageStats {
  source: PhotoColumnLayout['source'] | null;
  /** Table rows that reached the figure parse. */
  rows: number;
  /** Dropped because the qty or the rate and amount could not be read (header-less pages). */
  droppedNoFigures: number;
  /** Dropped because the name was too short (header-less pages). */
  droppedNoName: number;
  /** Rows with a rate. */
  withRate: number;
  /** Rows whose qty x rate = amount as read. */
  agreeing: number;
  /** What the column snapping did on this page ('applied', 'clean', 'clusters_3', ...); null when not tried. */
  snap: string | null;
  /** Rows with a name and no figures at all (the figures may sit on the row above or below). */
  descOnly: number;
  /** Rows with figures and no name. */
  figuresOnly: number;
  /** Rows with figures and a name. */
  nameAndFigures: number;
  /** Rows with a rate or amount whose qty cell is empty / has no digits. */
  qtyCellEmpty: number;
  qtyCellNoDigits: number;
  /** Row slope the page was straightened by, in degrees, as a bucket: 'none', '<0.5', '0.5-1', '1-2', '2+'. */
  slope: string;
  /** The rows were straightened band by band (a bent sheet whose row slope changes down the page). */
  slopeVaries: boolean;
  /** Qty cell empty, the quantity taken from the end of the name ("... 5 Pkt"). */
  qtyFromName: number;
  /** Qty cell empty and the name ends in a bare number / the batch cell starts with a number. */
  qtyEmptyNameEndsInNumber: number;
  qtyEmptyBatchStartsWithNumber: number;
  /** Qty cell empty, the quantity taken from the front of the batch cell (number x rate = amount). */
  qtyFromBatchCell: number;
  /** Qty empty, batch cell starts with a number, rule not applied: why (numbers; they add up with qtyFromBatchCell). */
  qtyBatchNoSplit: number;
  qtyBatchNoRateAmount: number;
  qtyBatchNoArithmetic: number;
  qtyBatchNotBatchShaped: number;
  /** The rest of the cell after the number, when it was not accepted: its shape (counts). */
  qtyBatchRestShapes: Record<string, number>;
  /** Why rows were not put together in reading order: '' when they were (or nothing to check). */
  orderRefused: string;
  /** Fragment lines merged into a neighbour before the drift alignment (whether or not it then paired). */
  fragmentsMerged: number;
  /** Rows the drift alignment put together differently from the height clustering. */
  rowsMoved: number;
  /** The table rows were re-aligned by the drift alignment (names and figures had drifted apart). */
  pairedByOrder: boolean;
  /** What the header search saw on this page. */
  header: HeaderInfo;
  /** The layout-fit check emptied the page. */
  fitRejected: boolean;
  /** Lines the page gave. */
  lines: number;
}

interface PxColumn {
  key: PhotoColumnKey;
  xMin: number;
  xMax: number;
}

const HEADER_KEYWORDS: Array<{ key: PhotoColumnKey; pattern: RegExp }> = [
  {
    key: 'serial',
    pattern: /^\s*(?:sr|s|si|sl)\.?\s*(?:no|n0|#)\.?\s*$|^\s*(?:sr|sl)\.?\s*$|^\s*#\s*$/i,
  },
  { key: 'description', pattern: /\b(item|description|product|particulars|drug|medicine)\b/i },
  // "Unit Price" / "Unit Cost" is the rate column, not the pack
  { key: 'pack', pattern: /\b(pack|uom|size)\b|\bunit\b(?!\s*(?:price|cost|rate))/i },
  { key: 'batchNo', pattern: /\b(batch|lot|b\.?\s*no)\b/i },
  { key: 'expiryDate', pattern: /\b(exp|expiry|exp\.?\s*date)\b/i },
  { key: 'invoicedQty', pattern: /\b(qty|quantity|qnty)\b/i },
  { key: 'unitCostUgx', pattern: /\b(cost|price|rate|mrp|unit\s*cost|unit\s*price)\b/i },
  { key: 'lineTotalUgx', pattern: /\b(amount|amt|total|ext|value)\b/i },
  { key: 'tax', pattern: /^\s*(?:tax|vat|gst)\s*$/i },
  { key: 'ignore', pattern: /^\s*per\s*$/i },
];

/** Header words that were added later, one group per flag, so each can be switched off on its own. */
export type HeaderWordGroup = 'name' | 'expiry' | 'qty' | 'rate';
const HEADER_EXTRA_WORDS: ReadonlyArray<{
  group: HeaderWordGroup;
  key: PhotoColumnKey;
  pattern: RegExp;
}> = [
  { group: 'name', key: 'description', pattern: /\b(goods|details|article)\b/i },
  { group: 'expiry', key: 'expiryDate', pattern: /\b(expiration|exp\.?\s*dt)\b/i },
  { group: 'qty', key: 'invoicedQty', pattern: /\bquan\b/i },
  { group: 'rate', key: 'unitCostUgx', pattern: /\b(ptr|p\.t\.r\.?)\b/i },
];

/** Does the header word list match this text for this key: 'base', an extra group that is on, or no. */
function headerWordMatch(
  kw: { key: PhotoColumnKey; pattern: RegExp },
  text: string,
  groups: ReadonlySet<HeaderWordGroup>,
): 'base' | HeaderWordGroup | null {
  if (kw.pattern.test(text)) return 'base';
  for (const ex of HEADER_EXTRA_WORDS) {
    if (ex.key === kw.key && groups.has(ex.group) && ex.pattern.test(text)) return ex.group;
  }
  return null;
}

export const headerWordGroups = (flags: Partial<ReconstructFlags>): Set<HeaderWordGroup> => {
  const g = new Set<HeaderWordGroup>();
  if (flags.hdrName) g.add('name');
  if (flags.hdrExpiry) g.add('expiry');
  if (flags.hdrQty) g.add('qty');
  if (flags.hdrRate) g.add('rate');
  return g;
};

/** Keys that make a header row usable as the table header. */
const MIN_HEADER_KEYS = 3;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)] ?? 0;
}

const MIN_SLOPE = Math.tan((0.2 * Math.PI) / 180);
const MAX_SLOPE = Math.tan((6 * Math.PI) / 180);

/**
 * Slope of the table's rows (tan of the angle, y grows downward) from the HEADER keywords: Description,
 * Quantity, Batch, Rate, Amount ... are one row of text, 4 to 8 points spread across the page, so the
 * slope between any two of them is unambiguous (nothing to mistake for a neighbouring row). The median
 * over all pairs survives a stray keyword elsewhere (a "Gross Amount" in the totals). Null without at
 * least four different header keys.
 */
export function estimateHeaderSlope(
  tokens: readonly PositionedTextToken[],
  groups: ReadonlySet<HeaderWordGroup> = new Set(),
): number | null {
  // One candidate per key: the TOPMOST short token that reads as that header word (a description
  // cell such as "ITEM 4 NAME" far below, or a "Gross Amount" in the totals, is not the header).
  const topmost = new Map<PhotoColumnKey, { key: PhotoColumnKey; x: number; y: number }>();
  for (const tok of splitMergedHeaderTokens(tokens, groups)) {
    if (tok.text.trim().split(/\s+/).length > 3 || tok.text.length > 24) continue;
    const cy = tok.y + (tok.height ?? 0) / 2;
    for (const kw of HEADER_KEYWORDS) {
      if (kw.key === 'ignore' || kw.key === 'tax' || kw.key === 'serial') continue;
      if (headerWordMatch(kw, tok.text, groups) !== null) {
        const prev = topmost.get(kw.key);
        // The topmost match per key (the header is the first table row). A stray keyword above the
        // table (a metadata "Rate" label) can win a key; the median over pairs absorbs one such outlier.
        if (!prev || cy < prev.y) {
          topmost.set(kw.key, { key: kw.key, x: tok.x + (tok.width ?? 0) / 2, y: cy });
        }
        break;
      }
    }
  }
  const hits = [...topmost.values()];
  if (new Set(hits.map((h) => h.key)).size < 4) return null;
  const width = Math.max(...hits.map((h) => h.x)) - Math.min(...hits.map((h) => h.x));
  const h = median(tokens.map((t) => t.height ?? 14));
  const slopes: number[] = [];
  for (let i = 0; i < hits.length; i++) {
    for (let j = i + 1; j < hits.length; j++) {
      const a = hits[i];
      const b = hits[j];
      if (!a || !b || a.key === b.key) continue;
      const dx = b.x - a.x;
      if (Math.abs(dx) < 0.25 * width) continue;
      // Same header row: keywords of a totals line far below do not count.
      if (Math.abs(b.y - a.y) > Math.max(3 * h, Math.abs(dx) * MAX_SLOPE * 1.3)) continue;
      slopes.push((b.y - a.y) / dx);
    }
  }
  if (slopes.length < 3) return null;
  const s = median(slopes);
  return Math.abs(s) >= MIN_SLOPE && Math.abs(s) <= MAX_SLOPE ? s : null;
}

/**
 * Slope of the text lines from the token centres alone, for a page with no readable header. It uses
 * only NEIGHBOURING tokens of one row (a little to the right of each other and less than one text
 * height apart in y): their slope is unambiguous, whereas the global "which slope makes the rows
 * sharpest" is not when the drift across the table is about one row pitch (a slope that shifts the
 * far-left descriptions by exactly one row sharpens the rows equally well, and leaves every row
 * without its description). Everything is relative to the median text height.
 */
export function estimateRowSlope(tokens: readonly PositionedTextToken[]): number | null {
  const sampled = neighbourSlopes(tokens);
  if (!sampled) return null;
  const { pts, H, slopes } = sampled;
  if (slopes.length < 20) return null;
  const s = median(slopes.map((p) => p.s));
  if (Math.abs(s) < MIN_SLOPE || Math.abs(s) > MAX_SLOPE) return null;
  // Does it really sharpen the rows? (Guards against a page whose rows are not rows at all.)
  const xc = pts.reduce((sum, p) => sum + p.x, 0) / pts.length;
  return rowSharpness(pts, H, (p) => s * (p.x - xc)) > rowSharpness(pts, H, () => 0) * 1.05
    ? s
    : null;
}

interface SlopePoint {
  x: number;
  y: number;
  h: number;
}

/**
 * Token centres, and the slope between every two NEIGHBOURING tokens of one row (a little to the right
 * of each other and less than one text height apart in y), with the height they were measured at.
 */
function neighbourSlopes(tokens: readonly PositionedTextToken[]): {
  pts: SlopePoint[];
  H: number;
  W: number;
  slopes: Array<{ y: number; s: number }>;
} | null {
  const pts = tokens
    .filter((t) => (t.width ?? 0) >= (t.height ?? 0) && t.text.trim().length >= 2)
    .map((t) => ({ x: t.x + (t.width ?? 0) / 2, y: t.y + (t.height ?? 0) / 2, h: t.height ?? 14 }))
    .sort((a, b) => a.x - b.x);
  if (pts.length < 12) return null;
  const H = median(pts.map((p) => p.h));
  const W = (pts[pts.length - 1]?.x ?? 0) - (pts[0]?.x ?? 0);
  if (W <= 0) return null;
  const slopes: Array<{ y: number; s: number }> = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    if (!a) continue;
    for (let j = i + 1; j < pts.length; j++) {
      const b = pts[j];
      if (!b) continue;
      const dx = b.x - a.x;
      if (dx > 0.25 * W) break;
      if (dx < 0.04 * W) continue;
      if (Math.abs(b.y - a.y) < 0.9 * H) slopes.push({ y: (a.y + b.y) / 2, s: (b.y - a.y) / dx });
    }
  }
  return { pts, H, W, slopes };
}

/** How sharply the points fall into rows once each is moved up by `shift`: higher is sharper. */
function rowSharpness(
  pts: readonly SlopePoint[],
  H: number,
  shift: (p: SlopePoint) => number,
): number {
  const bin = Math.max(2, H / 3);
  const hist = new Map<number, number>();
  for (const p of pts) {
    const k = Math.round((p.y - shift(p)) / bin);
    hist.set(k, (hist.get(k) ?? 0) + 1);
  }
  let sum = 0;
  for (const n of hist.values()) sum += n * n;
  return sum;
}

/**
 * The row slope at each height of the page, for a bent or curled sheet whose rows tilt more at one end
 * of the table than the other (one straight-line slope then lines the top up and pulls the bottom a
 * whole row out of step: the names on the left join the figures of the row above or below).
 */
export interface SlopeField {
  /** Band centres (y, top to bottom) and the row slope measured in each band. */
  bands: Array<{ y: number; slope: number }>;
  /** x the slope turns around (the middle of the text). */
  xc: number;
}

const FIELD_MIN_BANDS = 3;
const FIELD_MAX_BANDS = 8;
const FIELD_PER_BAND = 40; // slope samples per band, at least
/** The rows' tilt must differ by this many text heights across the page before the field is used. */
const FIELD_MIN_SPREAD = 0.5;

/** Row slope at height `y`: straight-line between the band centres, flat beyond the first and last. */
export function slopeAt(field: SlopeField, y: number): number {
  const b = field.bands;
  const first = b[0];
  const last = b[b.length - 1];
  if (!first || !last) return 0;
  if (y <= first.y) return first.slope;
  if (y >= last.y) return last.slope;
  for (let i = 1; i < b.length; i++) {
    const p = b[i - 1] as { y: number; slope: number };
    const q = b[i] as { y: number; slope: number };
    if (y <= q.y) return p.slope + ((q.slope - p.slope) * (y - p.y)) / Math.max(1e-9, q.y - p.y);
  }
  return last.slope;
}

/** How far (in y) a point at (x, y) sits from the straightened row through it. */
function fieldShift(field: SlopeField, x: number, y: number): number {
  // The row through (x, y) crosses the middle at y0 = y - slope(y0) * (x - xc); a few rounds settle it
  // (the slope changes slowly with height).
  let y0 = y;
  for (let k = 0; k < 3; k++) y0 = y - slopeAt(field, y0) * (x - field.xc);
  return y - y0;
}

/**
 * The row slope per band of the page, from neighbouring tokens of one row (as `estimateRowSlope`), when
 * the slope clearly changes down the page; null for a flat or evenly tilted page (one slope is enough
 * there, and the rows are grouped exactly as before). `single` is the one slope the page would be
 * straightened by otherwise (the header's or the rows'): the field is used only when it groups the rows
 * more sharply than that slope does.
 */
export function estimateSlopeField(
  tokens: readonly PositionedTextToken[],
  single: number | null,
): SlopeField | null {
  const sampled = neighbourSlopes(tokens);
  if (!sampled) return null;
  const { pts, H, W, slopes } = sampled;
  const nBands = Math.min(FIELD_MAX_BANDS, Math.floor(slopes.length / FIELD_PER_BAND));
  if (nBands < FIELD_MIN_BANDS) return null;
  const sorted = [...slopes].sort((a, b) => a.y - b.y);
  const raw: Array<{ y: number; slope: number }> = [];
  for (let k = 0; k < nBands; k++) {
    const part = sorted.slice(
      Math.floor((k * sorted.length) / nBands),
      Math.floor(((k + 1) * sorted.length) / nBands),
    );
    raw.push({ y: median(part.map((p) => p.y)), slope: median(part.map((p) => p.s)) });
  }
  // A running median of three: one band read off (a picture, a stamp) does not bend the rows around it.
  const bands = raw.map((b, k) => {
    if (k === 0 || k === raw.length - 1) return b;
    const three = [raw[k - 1], b, raw[k + 1]].map((q) => (q as { slope: number }).slope);
    return { y: b.y, slope: median(three) };
  });
  if (bands.some((b) => Math.abs(b.slope) > MAX_SLOPE)) return null;
  const lo = Math.min(...bands.map((b) => b.slope));
  const hi = Math.max(...bands.map((b) => b.slope));
  // How far apart the two ends of a row get between the flattest and the steepest band.
  if ((hi - lo) * W < FIELD_MIN_SPREAD * H) return null;
  const xc = pts.reduce((sum, p) => sum + p.x, 0) / pts.length;
  const field: SlopeField = { bands, xc };
  const one = single ?? 0;
  const sharpOne = rowSharpness(pts, H, (p) => one * (p.x - xc));
  const sharpField = rowSharpness(pts, H, (p) => fieldShift(field, p.x, p.y));
  return sharpField > sharpOne * 1.05 ? field : null;
}

/** Straightens token positions for row grouping by the slope of each band: y moves, x does not. */
function unskewTokensByField(
  tokens: readonly PositionedTextToken[],
  field: SlopeField,
): PositionedTextToken[] {
  return tokens.map((t) => {
    const cx = t.x + (t.width ?? 0) / 2;
    const cy = t.y + (t.height ?? 0) / 2;
    return { ...t, y: t.y - fieldShift(field, cx, cy) };
  });
}

/** Straightens token positions for row grouping: y is moved by the slope, x is not. */
function unskewTokens(
  tokens: readonly PositionedTextToken[],
  slope: number,
): PositionedTextToken[] {
  const pts = tokens.map((t) => t.x + (t.width ?? 0) / 2);
  const xc = pts.reduce((s, x) => s + x, 0) / Math.max(1, pts.length);
  return tokens.map((t, i) => ({ ...t, y: t.y - slope * ((pts[i] ?? xc) - xc) }));
}

/**
 * Clusters positioned text tokens (from pdf.js T0 text layer or PaddleOCR T1 bounding boxes)
 * into horizontal visual rows sorted top-to-bottom, with tokens in each row sorted left-to-right.
 * `center` clusters on the vertical centre of each box instead of its top, which is steadier for
 * OCR boxes of different heights (a "p" or "g" makes a box taller at the bottom only).
 */
export function clusterTokensIntoRows(
  tokens: readonly PositionedTextToken[],
  yTolerance?: number,
  options: { center?: boolean } = {},
): TextRow[] {
  const valid = tokens.filter((t) => t.text.trim().length > 0);
  if (valid.length === 0) return [];
  const yOf = (t: PositionedTextToken): number =>
    options.center ? t.y + (t.height ?? 14) / 2 : t.y;

  const heights = valid.map((t) => t.height ?? 14).filter((h) => h > 0);
  const medianH =
    heights.length > 0
      ? ([...heights].sort((a, b) => a - b)[Math.floor(heights.length / 2)] ?? 14)
      : 14;
  // Relative to the text height only (no pixel floor): the same page at 2200 or 3000 px groups alike.
  const tol = yTolerance ?? Math.max(2, medianH * (options.center ? 0.5 : 0.65));

  const sorted = [...valid].sort((a, b) => yOf(a) - yOf(b) || a.x - b.x);
  const rows: TextRow[] = [];

  for (const tok of sorted) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(yOf(tok) - last.y) <= tol) {
      last.tokens.push(tok);
      // Maintain running mean y for row stability
      last.y = last.tokens.reduce((s, t) => s + yOf(t), 0) / last.tokens.length;
    } else {
      rows.push({ y: yOf(tok), tokens: [tok] });
    }
  }

  for (const row of rows) {
    row.tokens.sort((a, b) => a.x - b.x);
  }
  return rows;
}

function tokenRight(t: PositionedTextToken): number {
  return t.x + (t.width ?? 40);
}

/**
 * OCR sometimes reads two neighbouring header cells as ONE box ("Description of Goods Quantity").
 * Such a token is split at the second keyword, each part getting its share of the box by character
 * count, so every column still gets a header position.
 */
function splitMergedHeaderTokens(
  tokens: readonly PositionedTextToken[],
  groups: ReadonlySet<HeaderWordGroup>,
): PositionedTextToken[] {
  const out: PositionedTextToken[] = [];
  for (const tok of tokens) {
    const words = tok.text.split(/\s+/).filter(Boolean);
    if (words.length < 2) {
      out.push(tok);
      continue;
    }
    // Which header key (if any) starts at each word.
    const keyOf = (w: string): PhotoColumnKey | null => {
      for (const kw of HEADER_KEYWORDS)
        if (kw.key !== 'ignore' && headerWordMatch(kw, w, groups) !== null) return kw.key;
      return null;
    };
    const pieces: string[][] = [];
    let current: string[] = [];
    let currentKey: PhotoColumnKey | null = null;
    for (const [wi, w] of words.entries()) {
      // "Unit Price" / "Unit Cost" is one rate header, not a pack cell followed by a price cell.
      const k =
        /^unit$/i.test(w) && /^(?:price|cost|rate)$/i.test(words[wi + 1] ?? '')
          ? 'unitCostUgx'
          : keyOf(w);
      if (k !== null && currentKey !== null && k !== currentKey) {
        pieces.push(current);
        current = [];
        currentKey = null;
      }
      current.push(w);
      if (k !== null) currentKey = k;
    }
    pieces.push(current);
    if (pieces.length < 2) {
      out.push(tok);
      continue;
    }
    const total = tok.text.length;
    let offset = 0;
    for (const piece of pieces) {
      const text = piece.join(' ');
      const w = tok.width ?? 40;
      out.push({
        ...tok,
        text,
        x: tok.x + (offset / total) * w,
        width: Math.max(10, (text.length / total) * w),
      });
      offset += text.length + 1;
    }
  }
  return out;
}

/** What the header search saw on a page (counts and fixed labels only; for the evaluation's diagnostics). */
export interface HeaderInfo {
  /** 'used' (4+ distinct columns), 'fewKeys' (3), 'none'. */
  status: 'used' | 'fewKeys' | 'none';
  /** The most distinct column words found in any single line (0 when none). */
  bestKeys: number;
  /**
   * No single line named enough columns, but two neighbouring lines together would have (a header split
   * over two lines). Only reported: such a pair is not used as the header, because a footer can look
   * the same, and the header slope estimate cannot tell a two-line header from a tilted one.
   */
  twoLineCandidate: boolean;
  /** Columns the header did not name, among description, qty, rate, amount, batch, expiry. */
  missing: string[];
  /** Extra header word groups that named a column of the header that was found. */
  extraWords: string[];
}

type HeaderHit = {
  key: PhotoColumnKey;
  token: PositionedTextToken;
  /** The extra word group that made this hit (the base word list did not match). */
  via?: HeaderWordGroup;
};

function headerHits(
  tokens: readonly PositionedTextToken[],
  groups: ReadonlySet<HeaderWordGroup>,
): HeaderHit[] {
  const hits: HeaderHit[] = [];
  const seen = new Set<PhotoColumnKey>();
  for (const tok of splitMergedHeaderTokens(tokens, groups)) {
    for (const kw of HEADER_KEYWORDS) {
      if (kw.key === 'ignore') {
        if (kw.pattern.test(tok.text)) {
          hits.push({ key: 'ignore', token: tok });
          break;
        }
        continue;
      }
      if (seen.has(kw.key)) continue;
      const how = headerWordMatch(kw, tok.text, groups);
      if (how !== null) {
        seen.add(kw.key);
        hits.push(
          how === 'base' ? { key: kw.key, token: tok } : { key: kw.key, token: tok, via: how },
        );
        break;
      }
    }
  }
  return hits;
}

const realHits = (hits: readonly HeaderHit[]): HeaderHit[] =>
  hits.filter((h) => h.key !== 'ignore' && h.key !== 'serial' && h.key !== 'tax');

function detectHeaderRowAndColumns(
  rows: readonly TextRow[],
  info?: HeaderInfo,
  groups: ReadonlySet<HeaderWordGroup> = new Set(),
): {
  headerRowIndex: number;
  columns: PxColumn[];
  distinctKeys: number;
} | null {
  let bestIdx = -1;
  let bestHits: HeaderHit[] = [];
  let bestKeys = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const hits = headerHits(row.tokens, groups);
    const real = realHits(hits);
    bestKeys = Math.max(bestKeys, real.length);
    if (real.length >= MIN_HEADER_KEYS && hits.length > bestHits.length) {
      bestHits = hits;
      bestIdx = i;
    }
  }

  // No single line names enough columns: would two neighbouring lines together? Only noted for the
  // diagnostics (see `HeaderInfo.twoLineCandidate`); the page is read as if it had no header.
  let twoLineCandidate = false;
  if (bestIdx < 0) {
    const heights = rows.flatMap((r) => r.tokens.map((t) => t.height ?? 0)).filter((h) => h > 0);
    const gapMax = 2.4 * (median(heights) || 20);
    for (let i = 0; i + 1 < rows.length && !twoLineCandidate; i++) {
      const a = rows[i] as TextRow;
      const b = rows[i + 1] as TextRow;
      if (b.y - a.y > gapMax) continue;
      const keys = new Set(
        realHits(headerHits([...a.tokens, ...b.tokens], groups)).map((h) => h.key),
      );
      const plausible =
        keys.has('description') || (keys.has('invoicedQty') && keys.has('lineTotalUgx'));
      if (keys.size >= MIN_HEADER_KEYS && plausible) twoLineCandidate = true;
    }
  }

  const finish = (): void => {
    if (!info) return;
    const keys = new Set(bestHits.map((h) => h.key));
    info.bestKeys = bestKeys;
    info.twoLineCandidate = twoLineCandidate;
    info.extraWords = [...new Set(bestHits.flatMap((h) => (h.via ? [h.via] : [])))];
    info.missing =
      bestIdx < 0
        ? []
        : (
            [
              'description',
              'invoicedQty',
              'unitCostUgx',
              'lineTotalUgx',
              'batchNo',
              'expiryDate',
            ] as const
          ).filter((k) => !keys.has(k));
    info.status = bestIdx < 0 ? 'none' : keys.size >= 4 ? 'used' : 'fewKeys';
  };

  if (bestIdx < 0) {
    finish();
    return null;
  }

  bestHits.sort((a, b) => a.token.x - b.token.x);
  const columns: PxColumn[] = bestHits.map((h, idx) => {
    const prev = bestHits[idx - 1];
    const next = bestHits[idx + 1];
    // Boundary = middle of the gap between two headers: a number right-aligned under its header
    // and a description running past its header both stay on the right side of it.
    const xMin = prev ? (tokenRight(prev.token) + h.token.x) / 2 : -Infinity;
    const xMax = next ? (tokenRight(h.token) + next.token.x) / 2 : Infinity;
    return { key: h.key, xMin, xMax };
  });

  finish();
  return {
    headerRowIndex: bestIdx,
    columns,
    distinctKeys: new Set(bestHits.map((h) => h.key)).size,
  };
}

function toFractions(columns: readonly PxColumn[], pageWidth: number): PhotoColumn[] {
  const w = Math.max(1, pageWidth);
  return columns.map((c) => ({
    key: c.key,
    xMin: Number.isFinite(c.xMin) ? c.xMin / w : -1,
    xMax: Number.isFinite(c.xMax) ? c.xMax / w : 2,
  }));
}

function fromFractions(columns: readonly PhotoColumn[], pageWidth: number): PxColumn[] {
  return columns.map((c) => ({
    key: c.key,
    xMin: c.xMin <= 0 ? -Infinity : c.xMin * pageWidth,
    xMax: c.xMax >= 1 ? Infinity : c.xMax * pageWidth,
  }));
}

/** Columns that hold only a short figure (Sr.No). Tax and `per` hold words too (GST, Nos): not here. */
const SHORT_ONLY_KEYS: ReadonlySet<PhotoColumnKey> = new Set(['serial']);

function assignColumn(tok: PositionedTextToken, columns: readonly PxColumn[]): PhotoColumnKey {
  const left = tok.x;
  const right = tokenRight(tok);
  // The column the box overlaps most (a long description that reaches into the next column
  // still belongs to the description); ties and no overlap go to the nearest column centre.
  let best: PxColumn | null = null;
  let bestOverlap = 0;
  for (const col of columns) {
    const o = Math.min(right, col.xMax) - Math.max(left, col.xMin);
    if (o > bestOverlap) {
      bestOverlap = o;
      best = col;
    }
  }
  if (best && SHORT_ONLY_KEYS.has(best.key) && tok.text.replace(/[^A-Za-z]/g, '').length >= 3) {
    // The serial-number column holds short figures: a token with a word in it never belongs to it. It goes to the description column (a header box that runs wide into the
    // description column must not swallow the descriptions).
    const desc = columns.find((c) => c.key === 'description');
    if (desc) return desc.key;
    const text = columns.find((c) => !SHORT_ONLY_KEYS.has(c.key));
    return text?.key ?? best.key;
  }
  if (best) return best.key;
  const centre = (left + right) / 2;
  let bestKey: PhotoColumnKey = 'description';
  let bestDist = Infinity;
  for (const col of columns) {
    const lo = Number.isFinite(col.xMin) ? col.xMin : left;
    const hi = Number.isFinite(col.xMax) ? col.xMax : right;
    const d = Math.abs(centre - (lo + hi) / 2);
    if (d < bestDist) {
      bestDist = d;
      bestKey = col.key;
    }
  }
  return bestKey;
}

const FIGURE_KEYS: ReadonlySet<PhotoColumnKey> = new Set([
  'invoicedQty',
  'unitCostUgx',
  'lineTotalUgx',
  'expiryDate',
]);
/** Digits followed by a strength unit: "500 MG", "100 ML", "5 %". */
const STRENGTH_TAIL = /^\d[\d.,]*\s*(?:mg|mcg|g|kg|ml|l|iu|%)$/i;
/** A quantity ("5 Pkt", "10"), an amount ("12,500.00") or a date ("30-Sep-27"): what a figure cell holds. */
const FIGURE_TEXT = /^\d[\d,./-]*(?:[A-Za-z]{3,4}[\d./-]*)?(?:\s+[A-Za-z]{1,5})?$/;

/** A quantity, with free goods and a unit word or not: "2", "10+2 Pkt", "25 Sct". */
/** A qty box with a unit word and one more token after it: "40 Unt 480317". */
const QTY_WORD_TAIL = /^\s*(\d{1,4}(?:\s*\+\s*\d{1,3})?\s+[A-Za-z]{2,5}\.?)\s+(\S+)\s*$/;
const QTY_LEAD = /^\d{1,4}(?:\s*\+\s*\d{1,3})?(?:\s+[A-Za-z]{2,5}\.?)?$/;

/**
 * Text that can stand as a batch in a batch cell: what `cleanBatchCell` keeps, never a date, a
 * pack text or an amount. Digits alone are allowed ("5183"): only the box's position says so.
 */
function isBatchShaped(text: string): boolean {
  const t = text.trim();
  if (!t || /,\d{3}/.test(t) || /\.\d{2}$/.test(t.replace(/\s+/g, ''))) return false;
  if (normalizeExpiry(t) !== null || looksLikePackText(t)) return false;
  return cleanBatchCell(t).value !== '';
}

/**
 * A qty box that runs on into the empty batch column ("7 Pkt 5183", "30 Sct 073"): split at the
 * space nearest to where the box crosses into the batch column, only when the left part reads as a
 * quantity and the right part as a batch. The position is the evidence that the right part is the
 * batch, so a batch of digits only is kept ("2 Box 1000" inside the qty column stays as it is).
 */
function splitQtyIntoBatch(
  tok: PositionedTextToken,
  boundary: number,
): PositionedTextToken[] | null {
  const text = tok.text.trim();
  const width = tok.width ?? 0;
  // "5 PktKL2305A": the unit word glued to the batch is split later, in the cell (splitQtyBatch).
  if (width <= 0 || /^\d{1,4}\s*\S+$/.test(text)) return null;
  const cut = Math.round(((boundary - tok.x) / width) * text.length);
  for (let i = 1; i < text.length - 1; i++) {
    if (text[i] !== ' ' || Math.abs(i - cut) > 4) continue;
    const leftText = text.slice(0, i).trim();
    const rightText = text.slice(i + 1).trim();
    if (!QTY_LEAD.test(leftText) || !isBatchShaped(rightText)) continue;
    const share = i / text.length;
    return [
      { ...tok, text: leftText, width: Math.max(10, width * share) },
      {
        ...tok,
        text: rightText,
        x: tok.x + width * share,
        width: Math.max(10, width * (1 - share)),
      },
    ];
  }
  return null;
}

/**
 * Splits a text box that overlaps two columns when the words in the right-hand column read as a
 * figure and the box is mostly (30 % or more) in that column. Everything is relative to the box.
 */
function splitAcrossColumns(
  tok: PositionedTextToken,
  columns: readonly PxColumn[],
  rowTokens: readonly PositionedTextToken[],
): PositionedTextToken[] {
  const words = tok.text.trim().split(/\s+/);
  const width = tok.width ?? 0;
  if (words.length < 2 || width <= 0) return [tok];
  const left = tok.x;
  const right = tokenRight(tok);
  const overlaps = columns
    .map((col) => ({ col, o: Math.min(right, col.xMax) - Math.max(left, col.xMin) }))
    .filter((c) => c.o > 0)
    .sort((a, b) => b.o - a.o);
  const main = overlaps[0];
  const other = overlaps[1];
  // A qty box that reaches the batch column needs only its last two characters there: the columns
  // drift down a photo, so the batch part often sits mostly over the qty column.
  // Either column can hold most of the box; the batch column is the one on the right.
  const pair = main && other ? [main, other].sort((a, b) => a.col.xMin - b.col.xMin) : [];
  const qtyIntoBatch =
    pair[0]?.col.key === 'invoicedQty' &&
    pair[1]?.col.key === 'batchNo' &&
    Math.min(pair[0].o, pair[1].o) >= (2 * width) / tok.text.trim().length;
  if (!main || !other || (other.o < 0.3 * width && !qtyIntoBatch)) return [tok];
  // Only a split to the right: the description keeps its own text.
  if (other.col.xMin < main.col.xMin && !qtyIntoBatch) return [tok];
  // A real merged box leaves the right-hand column EMPTY (its text is in the box). A column with a
  // token of its own is a long description that merely reaches over the boundary: never split that.
  if (
    rowTokens.some(
      (o) =>
        o !== tok && Math.min(tokenRight(o), other.col.xMax) - Math.max(o.x, other.col.xMin) > 0,
    )
  ) {
    return [tok];
  }
  // The qty box ran into the batch column ("7 Pkt 5183"): split where the box crosses into it.
  if (qtyIntoBatch) {
    return splitQtyIntoBatch(tok, pair[1]?.col.xMin ?? other.col.xMin) ?? [tok];
  }
  if (!FIGURE_KEYS.has(other.col.key)) return [tok];
  if (main.col.key !== 'description' && !FIGURE_KEYS.has(main.col.key)) return [tok];
  const boundary = other.col.xMin;
  const text = tok.text.trim();
  const cut = Math.round(((boundary - left) / width) * text.length);
  // The leftmost space, within a few characters of the cut, after which the rest reads as a figure.
  let best = -1;
  for (let i = 1; i < text.length - 1; i++) {
    if (text[i] !== ' ' || Math.abs(i - cut) > 6) continue;
    const rest = text.slice(i + 1).trim();
    // A strength ("500 MG", "100 ML") is part of the name, not a quantity.
    if (FIGURE_TEXT.test(rest) && !STRENGTH_TAIL.test(rest)) {
      best = i;
      break;
    }
  }
  if (best <= 0) return [tok];
  const leftText = text.slice(0, best).trim();
  const rightText = text.slice(best + 1).trim();
  if (!leftText) return [tok];
  const share = best / text.length;
  return [
    { ...tok, text: leftText, width: Math.max(10, width * share) },
    { ...tok, text: rightText, x: left + width * share, width: Math.max(10, width * (1 - share)) },
  ];
}

const QTY_UNIT =
  /(\d+)\s*(?:PKTS?|PKS?|PCS?|BOX(?:ES)?|BTLS?|TABS?|STRIPS?|NOS?|CTNS?|PACKS?|UNITS?)\b/i;

/**
 * Quantity of a qty cell. "5 Pkt" is 5; a pack text that leaked into the cell ("10x10", "10 x 10")
 * is never a quantity. "10+2" is 10 invoiced and 2 free.
 */
export function parseQty(raw: string): { qty: number; free: number } {
  const fixed = raw
    // Thousands separators: "1,200" is 1200, never 1 or 200 (review R5-S3).
    .replace(/\b\d{1,3}(?:,\d{3})+\b/g, (m) => m.replace(/,/g, ''))
    .replace(/(?<=\d)[Oo](?=\d|\b)|(?<=\b)[Oo](?=\d)/g, '0')
    .replace(/\d+\s*[xX×*]\s*\d+(?:\s*[xX×*]\s*\d+)*/g, ' ');
  const plus = /(\d+)\s*\+\s*(\d+)/.exec(fixed);
  if (plus?.[1] && plus[2]) return { qty: Number(plus[1]), free: Number(plus[2]) };
  const unit = QTY_UNIT.exec(fixed);
  if (unit?.[1]) return { qty: Math.max(0, Number.parseInt(unit[1], 10) || 0), free: 0 };
  const m = /\d+/.exec(fixed);
  return { qty: m ? Math.max(0, Number.parseInt(m[0], 10) || 0) : 0, free: 0 };
}

// Letters match in either case, but a plural "s" only in lowercase: "20 PktSB2301" is Pkt + SB2301.
const ci = (w: string): string =>
  [...w].map((c) => `[${c.toUpperCase()}${c.toLowerCase()}]`).join('');
const QTY_UNIT_WORD = `(?:${ci('pkt')}(?:S(?=[\\s.])|s)?|${ci('pk')}[lI1](?=[\\sA-Za-z])s?|${ci('pc')}s?|${ci('tab')}s?|${ci('btl')}(?:S(?=[\\s.])|s)?|${ci('bot')}(?:S(?=[\\s.])|s)?|${ci('dos')}|${ci('box')}(?:es)?|${ci('nos')}|${ci('vial')}s?|${ci('amp')}s?)`;
const QTY_THEN_BATCH = new RegExp(
  `^\\s*(\\d{1,4})\\s*(${QTY_UNIT_WORD})\\.?\\s*([A-Za-z0-9][A-Za-z0-9/-]*)\\s*$`,
);
// In the batch cell only the exact "N Pkt" form (a space after the number) counts: a real batch such
// as "10PC123" or "12PK1234" must never be read as a quantity.
const PKT_THEN_BATCH = /^\s*(\d{1,4})\s+([Pp][kK][tT]s?)\.?\s*([A-Za-z0-9][A-Za-z0-9/-]*)\s*$/;
// Only the mixed-case OCR form ("Pkt", "pkt"): an all-capitals "PKT2024" is a real batch.
const NAME_ENDS_WITH_QTY = new RegExp(`^(.*\\S)\\s+(\\d{1,4})\\s*(${QTY_UNIT_WORD})\\.?\\s*$`);
const LEADING_PKT = /^\s*(?:Pkt|pkt)s?\.?\s*(?=[A-Za-z0-9/-]{3,})/;
const QTY_HAS_UNIT = new RegExp(`\\d\\s*${QTY_UNIT_WORD}\\b`, 'i');

/** A tail is taken as a batch only when it reads like one: letters with digits, or a long number. */
function looksLikeBatch(t: string): boolean {
  // never a date ("30-Nov-29" beside the qty is the expiry, not the batch)
  if (t.startsWith('-') || looksLikePackText(t) || normalizeExpiry(t) !== null) return false;
  return (/[A-Za-z]/.test(t) && /\d/.test(t)) || /^\d{5,7}$/.test(t);
}

/**
 * One OCR box can run the quantity into the batch ("20 PktA9AAA999", "3 Pkt 999999"): it lands in
 * the qty cell (or the batch cell) and the row would read qty 0 and a batch with the unit letters
 * in front. Splits it: qty = the number and unit, batch = the rest, but only when the rest reads like
 * a batch (never pack text such as "10x10" or "100ml"). A batch cell that already holds a value is
 * kept; a leading "Pkt" is stripped from a batch only beside a qty cell with a unit.
 */
export function splitQtyBatch(qty: string, batch: string): { qty: string; batch: string } {
  let q = qty;
  let b = batch;
  let split = false;
  const inQty = QTY_THEN_BATCH.exec(q);
  if (inQty?.[1] && inQty[2] && inQty[3] && looksLikeBatch(inQty[3])) {
    q = `${inQty[1]} ${inQty[2]}`;
    split = true;
    if (!b.trim()) b = inQty[3];
  } else if (!/\d/.test(q)) {
    const inBatch = PKT_THEN_BATCH.exec(b);
    if (inBatch?.[1] && inBatch[2] && inBatch[3] && looksLikeBatch(inBatch[3])) {
      q = `${inBatch[1]} ${inBatch[2]}`;
      b = inBatch[3];
      split = true;
    }
  }
  if (split || QTY_HAS_UNIT.test(q)) {
    const stripped = b.replace(LEADING_PKT, '');
    if (stripped !== b && looksLikeBatch(stripped)) b = stripped;
  }
  return { qty: q.trim(), batch: b.trim() };
}

function editDistance(a: string, b: string): number {
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0] as number;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j] as number;
      dp[j] = Math.min(
        (dp[j] as number) + 1,
        (dp[j - 1] as number) + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = tmp;
    }
  }
  return dp[b.length] as number;
}

/**
 * When qty x rate does not equal the amount, ONE of the three was misread. Repairs it only when
 * exactly one field has a consistent replacement that is a whole number and within one digit edit
 * of what was read (never invents a value). Returns the field repaired, or null.
 */
export function repairRow(
  qty: number,
  rate: number,
  amount: number,
): { field: 'invoicedQty' | 'unitCostUgx' | 'lineTotalUgx'; value: number } | null {
  if (qty <= 0 || rate <= 0 || amount <= 0) return null;
  // An amount below qty x rate is the pattern of a printed discount: nothing is repaired.
  if (amount < qty * rate * 0.995) return null;
  if (Math.abs(qty * rate - amount) <= Math.max(1, qty * rate * 0.005)) return null;
  const options: Array<{
    field: 'invoicedQty' | 'unitCostUgx' | 'lineTotalUgx';
    value: number;
    read: number;
  }> = [];
  const qtyFromAmount = amount / rate;
  if (
    String(qty).length >= 2 &&
    Number.isInteger(qtyFromAmount) &&
    qtyFromAmount >= 1 &&
    qtyFromAmount <= 100000
  ) {
    options.push({ field: 'invoicedQty', value: qtyFromAmount, read: qty });
  }
  const rateFromAmount = amount / qty;
  if (Number.isInteger(rateFromAmount) && rateFromAmount >= 1) {
    options.push({ field: 'unitCostUgx', value: rateFromAmount, read: rate });
  }
  options.push({ field: 'lineTotalUgx', value: qty * rate, read: amount });
  const near = options.filter((o) => editDistance(String(o.read), String(o.value)) <= 1);
  return near.length === 1 && near[0] ? { field: near[0].field, value: near[0].value } : null;
}

const DATE_VALUE =
  '(\\d{1,4}[-/.]\\d{1,2}[-/.]\\d{2,4}|\\d{1,2}[-/.\\s][A-Za-z0-9]{3,9}[-/.\\s,]*\\d{2,4})';
const INVOICE_NO_PATTERNS: RegExp[] = [
  /\b(?:INVOICE|INV|BILL)\.?\s*(?:NO|NUMBER|NUM|#)\.?\s*[:：.-]?\s*([A-Z0-9][A-Z0-9/_.-]{2,})/i,
  /\b(?:INVOICE|INV|BILL)\s*[:：#-]\s*([A-Z0-9][A-Z0-9/_.-]{2,})/i,
];
const TOTAL_ROW = /^(?:GRAND\s+|NET\s+|INVOICE\s+|TOTAL\s+)?(?:TOTAL|AMOUNT\s+PAYABLE)\b/i;
const FINAL_TOTAL_ROW =
  /^(?:GRAND\s+TOTAL|NET\s+(?:TOTAL|AMOUNT|PAYABLE)|INVOICE\s+TOTAL|AMOUNT\s+PAYABLE|TOTAL\s+AMOUNT)\b/i;
/** A row under the lines that ends the table with no total on it. */
const TABLE_END_ROW = /^\s*(?:AMOUNT\s+CHARGEABLE|AMOUNT\s+IN\s+WORDS|IN\s+WORDS)\b/i;
const SUMMARY_ROW = /^(?:SUB[\s-]*TOTAL|VAT|TAX|DISCOUNT|BALANCE\s*DUE|ROUND(?:ING)?)\b/i;
const NOT_A_SUPPLIER =
  /invoice|date|tel|phone|e-?mail|www\.|tin\b|gstin|vat|original|duplicate|copy|page\b|cash|credit/i;

interface PageParse {
  supplierName: string;
  /** The supplier from the page's footer ("For <company> Ltd"), used when no page shows one at the top. */
  footerSupplier: string;
  invoiceNo: string;
  invoiceDate: string | null;
  declaredTotal: { value: number; final: boolean } | null;
  lines: DraftInvoiceLine[];
  confidences: CellConfidence[];
  layout: PhotoColumnLayout | null;
  /** A saved layout was used and did not fit this page (it yielded nothing usable). */
  templateRejected: boolean;
  stats: PageStats;
}

/**
 * A table row, not a heading: it holds a money figure ("4,750.00") or an expiry ("30-Nov-29"), or
 * starts with a row number and a name ("31 Zorvilex Tabs ..."). The supplier is never read from one.
 */
function looksLikeItemRow(row: TextRow): boolean {
  if (row.tokens.some((t) => MONEY_SHAPE.test(t.text.trim()) || isExpiryBox(t.text))) return true;
  return /^\s*\d{1,3}\.?\s+[A-Za-z]/.test(rowText(row));
}

/** "For Example Medical Ltd.(Branch)" above the signature: the company the invoice is from. */
/** Words of the buyer's receipt block: a "For <company>" after them names the buyer. */
const RECEIPT_WORDS = /\b(?:receiv\w*|customer|buyer|consignee|accepted|goods\s+in)\b/i;
const FOOTER_FOR = /(?:^|\s)(?:For|FOR)\s+([A-Za-z][^()]{2,80})/;
/** The name must end in a company form, so a sentence ("for any queries") is never taken. */
const COMPANY_END = /\b(?:Ltd|Limited|LLC|Inc|PLC|SMC|Co|Company)\.?$/i;

/**
 * The supplier from a page's footer, for a page whose top shows none: the "For <company> Ltd"
 * line printed above the signature. Only in the lower half of the page, and only a name that ends
 * in a company form ("Ltd", "Limited", ...).
 */
function footerSupplier(rows: readonly TextRow[]): string {
  for (let i = Math.floor(rows.length / 2); i < rows.length; i++) {
    const row = rows[i] as TextRow;
    for (const text of rowPhrases(row)) {
      const m = FOOTER_FOR.exec(text);
      // "Received by ... For <buyer> Ltd" is the buyer signing for the goods, not the supplier.
      if (!m || RECEIPT_WORDS.test(text.slice(0, m.index))) continue;
      const name = (m[1] ?? '')
        .trim()
        .replace(/^(?:and\s+)?on\s+behalf\s+of\s+/i, '')
        .replace(/\s+/g, ' ');
      if (
        COMPANY_END.test(name) &&
        name.replace(/[^A-Za-z]/g, '').length >= 5 &&
        !NOT_A_SUPPLIER.test(name)
      )
        return name;
    }
  }
  return '';
}

/**
 * The row's text as phrases: boxes joined while the gap between them is under about two text
 * heights. A footer's left block ("Received by") and right block ("For <company> Ltd") stay apart.
 */
function rowPhrases(row: TextRow): string[] {
  const toks = [...row.tokens].sort((a, b) => a.x - b.x);
  const out: string[] = [];
  let cur = '';
  let right = -Infinity;
  for (const t of toks) {
    const h = t.height ?? 20;
    if (cur && t.x - right > 2 * h) {
      out.push(cur);
      cur = '';
    }
    cur = cur ? `${cur} ${t.text}` : t.text;
    right = Math.max(right, tokenRight(t));
  }
  if (cur) out.push(cur);
  return out;
}

/** A row that starts the buyer's block ("Buyer (Bill to)", "Consignee (Ship to)"). */
const BUYER_LABEL = /^\s*(?:buyer|bill(?:ed)?\s+to|ship(?:ped)?\s+to|consignee|sold\s+to)\b/i;

/**
 * A company name in the row's first box when the row also holds other text ("<Company> Ltd" beside
 * "Invoice No."): only a name that ends in a company form, cut before any bracket.
 */
function companyAtRowStart(row: TextRow): string {
  const first = [...row.tokens].sort((a, b) => a.x - b.x)[0];
  const name = (first?.text.split('(')[0] ?? '').trim().replace(/\s+/g, ' ');
  return COMPANY_END.test(name) &&
    name.replace(/[^A-Za-z]/g, '').length >= 5 &&
    !NOT_A_SUPPLIER.test(name)
    ? name
    : '';
}

function rowText(row: TextRow): string {
  return row.tokens
    .map((t) => t.text)
    .join(' ')
    .trim();
}

/** Value written below a label ("Invoice No." above "1234") in the row under it. */
function valueBelow(
  rows: readonly TextRow[],
  rowIndex: number,
  label: RegExp,
  value: RegExp,
): string | null {
  const row = rows[rowIndex];
  const next = rows[rowIndex + 1];
  if (!row || !next) return null;
  for (const tok of row.tokens) {
    if (!label.test(tok.text)) continue;
    // Relative to the text height, so the same page at another resolution reads alike.
    const th = tok.height ?? 14;
    const left = tok.x - 0.8 * th;
    const right = tokenRight(tok) + 2.5 * th;
    for (const cand of next.tokens) {
      if (tokenRight(cand) < left || cand.x > right) continue;
      const m = value.exec(cand.text);
      if (m?.[1]) return m[1];
    }
  }
  return null;
}

const MONEY_SHAPE = /^\d[\d,.'\u2019]*[.,]\d{2}$/;

/** x clusters of a sorted list: a gap wider than `gap` starts a new cluster. */
function clusterX(values: number[], gap: number): number[][] {
  const out: number[][] = [];
  for (const v of [...values].sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && v - (last[last.length - 1] ?? v) <= gap) last.push(v);
    else out.push([v]);
  }
  return out;
}

/**
 * Fits carried or saved columns to the page's own data. On a continuation page the table can sit a
 * little left or right of where page 1 had it, and a rate column that lands between the real rate and
 * amount figures reads as no rate at all. The expiry-shaped and money-shaped boxes show where those
 * columns really are: their boundaries are moved to the gaps between those clusters, only when the move
 * lies near the old columns (at most 8 text heights away) and the data clearly shows the columns (three expiry boxes, and
 * two money clusters). Otherwise the columns are left as they were.
 */
export function snapColumnsToData(
  columns: readonly PxColumn[],
  tokens: readonly PositionedTextToken[],
  info?: { status: string },
): PxColumn[] {
  const done = (status: string, cols: PxColumn[] = [...columns]): PxColumn[] => {
    if (info) info.status = status;
    return cols;
  };
  const idx = (k: PhotoColumnKey): number => columns.findIndex((c) => c.key === k);
  const ie = idx('expiryDate');
  const ir = idx('unitCostUgx');
  const ia = idx('lineTotalUgx');
  // only when expiry, rate and amount sit side by side: a column between them would be swallowed
  if (ie < 0 || ir !== ie + 1 || ia !== ir + 1) return done('not_adjacent');
  const h = median(tokens.map((t) => t.height ?? 0).filter((v) => v > 0)) || 20;
  const maxMove = 8 * h;
  const expiryAll = tokens.filter(
    (t) =>
      /\d/.test(t.text) &&
      /[-/.]/.test(t.text) &&
      t.text.length >= 5 &&
      normalizeExpiry(t.text) !== null &&
      !MONEY_SHAPE.test(t.text),
  );
  const moneyAll = tokens.filter((t) => MONEY_SHAPE.test(t.text.trim()));
  // Table rows only: expiry boxes in the usual column (a date elsewhere on the page is not one) and the
  // money boxes on the rows between the first and last of them (footer totals are not columns).
  const expX = median(expiryAll.map((t) => t.x + (t.width ?? 0) / 2));
  const expiryToks = expiryAll.filter((t) => Math.abs(t.x + (t.width ?? 0) / 2 - expX) <= 6 * h);
  const yLo = Math.min(...expiryToks.map((t) => t.y)) - h;
  const yHi = Math.max(...expiryToks.map((t) => t.y)) + h;
  const moneyToks = moneyAll.filter((t) => t.y >= yLo && t.y <= yHi);
  if (expiryAll.length < 3 || moneyAll.length < 6) return done('few_boxes');
  const clusters = clusterX(
    moneyToks.map((t) => tokenRight(t)),
    2.5 * h,
  ).filter((c) => c.length >= 2);
  // rate and amount are the two clusters nearest the carried boundaries, in order
  if (expiryToks.length < 3 || moneyToks.length < 6) return done('few_boxes');
  // exactly rate and amount: a third money column (discount, tax) makes the clusters ambiguous
  if (clusters.length !== 2)
    return done(`clusters_${clusters.length >= 4 ? '4plus' : String(clusters.length)}`);
  const rc = columns[ir] as PxColumn;
  const ac = columns[ia] as PxColumn;
  const rateRight = Number.isFinite(rc.xMax) ? rc.xMax : (rc.xMin as number) + 4 * h;
  const amountRight = Number.isFinite(ac.xMax) ? ac.xMax : rateRight + 6 * h;
  // rate and amount are the two neighbouring clusters that sit closest to where the columns were
  const mid = (c: number[]): number => c[Math.floor(c.length / 2)] ?? 0;
  let rateCluster: number[] | undefined;
  let amountCluster: number[] | undefined;
  let bestScore = Infinity;
  for (let i = 0; i + 1 < clusters.length; i++) {
    const lo = clusters[i] as number[];
    const hi = clusters[i + 1] as number[];
    const score = Math.abs(mid(lo) - rateRight) + Math.abs(mid(hi) - amountRight);
    if (score < bestScore) {
      bestScore = score;
      rateCluster = lo;
      amountCluster = hi;
    }
  }
  if (!rateCluster || !amountCluster) return done('no_pair');
  // the data must lie near where the columns were (at most 8 text heights away)
  if (
    Math.abs(mid(rateCluster) - rateRight) > maxMove ||
    Math.abs(mid(amountCluster) - amountRight) > maxMove
  )
    return done('far');
  // Already clean: every expiry, rate and amount box sits inside its own carried column. Nothing to fix.
  const centre = (t: PositionedTextToken): number => t.x + (t.width ?? 0) / 2;
  const inside = (t: PositionedTextToken, c: PxColumn): boolean =>
    centre(t) >= c.xMin && centre(t) <= c.xMax;
  const ec = columns[ie] as PxColumn;
  const rateToks = moneyToks.filter((t) => rateCluster.includes(tokenRight(t)));
  const amountToks = moneyToks.filter((t) => amountCluster.includes(tokenRight(t)));
  if (
    expiryToks.every((t) => inside(t, ec)) &&
    rateToks.every((t) => inside(t, rc)) &&
    amountToks.every((t) => inside(t, ac))
  )
    return done('clean');
  const rateMax = Math.max(...rateCluster);
  const amountMax = Math.max(...amountCluster);
  if (rateMax >= amountMax) return done('unordered');
  const rateMin = Math.min(...rateToks.map((t) => t.x));
  const amountMin = Math.min(...amountToks.map((t) => t.x));
  const expiryMax = Math.max(...expiryToks.map((t) => tokenRight(t)));
  const expiryMin = Math.min(...expiryToks.map((t) => t.x));
  const next = columns.slice();
  const move = (i: number, key: 'xMin' | 'xMax', value: number): boolean => {
    const c = next[i] as PxColumn;
    const old = c[key];
    if (Number.isFinite(old) && Math.abs(old - value) > 2 * maxMove) return false;
    next[i] = { ...c, [key]: value };
    return true;
  };
  const b1 = (expiryMax + rateMin) / 2; // expiry | rate
  const b2 = (rateMax + amountMin) / 2; // rate | amount
  if (!(expiryMin < b1 && b1 < b2)) return done('unordered');
  const ok =
    move(ie, 'xMax', b1) && move(ir, 'xMin', b1) && move(ir, 'xMax', b2) && move(ia, 'xMin', b2);
  if (!ok) return done('refused');
  // the column after amount (tax) starts where amount's figures end; the amount column reaches them
  if (Number.isFinite(ac.xMax) && ac.xMax < amountMax) {
    move(ia, 'xMax', amountMax + h);
    if (ia + 1 < next.length) move(ia + 1, 'xMin', amountMax + h);
  }
  return done('applied', next);
}

/** A quantity box: "5 Pkt", "15 Bot", "10+2", "20", or one with a batch run into it ("5 Pkt 84103"). */
const DATA_QTY_LEAD = /^\s*(\d{1,4})(?:\s*\+\s*\d{1,3})?(?:\s+[A-Za-z]{2,5}\.?)?(?:\s+\S+)?\s*$/;
/** The same, with nothing after the unit word. */
const DATA_QTY_ONLY = /^\s*\d{1,4}(?:\s*\+\s*\d{1,3})?(?:\s+[A-Za-z]{2,5}\.?)?\s*$/;
/** A row number at the front of a table row. */
const DATA_SERIAL = /^\s*\d{1,3}\.?\s*$/;
/** Rows read before the columns can be worked out from the figures. */
const DATA_MIN_ROWS = 3;
/** The order of the columns that can be worked out from the figures. */
const DATA_ORDER: readonly PhotoColumnKey[] = [
  'serial',
  'description',
  'invoicedQty',
  'batchNo',
  'expiryDate',
  'unitCostUgx',
  'lineTotalUgx',
  'tax',
];

function isExpiryBox(text: string): boolean {
  const t = text.trim();
  return (
    /\d/.test(t) &&
    /[-/.]/.test(t) &&
    t.length >= 5 &&
    !MONEY_SHAPE.test(t) &&
    normalizeExpiry(t) !== null
  );
}

/** Columns worked out from a page's own rows, and the rows that showed them. */
interface DataColumns {
  columns: PxColumn[];
  /** Centre height of the first and last row that showed the columns. */
  yFirst: number;
  yLast: number;
  /** Rows that showed the columns (qty x rate = amount, in the expected order). */
  rows: number;
}

/**
 * Columns for a page with no header row and nothing carried from an earlier page: a continuation
 * page photographed on its own. A row shows the columns when it reads, left to right, a name, a
 * quantity ("5 Pkt", "15 Bot", "20"), optional batch and expiry boxes, then a rate and an amount with
 * quantity x rate = amount. Only that order is recognised (a batch or expiry before the quantity is
 * another layout and gives no columns). At least three such rows are needed, and the column
 * boundaries must come out in order; otherwise null and the page reads no lines, as before.
 */
function inferColumnsFromData(rows: readonly TextRow[]): DataColumns | null {
  const heights = rows.flatMap((r) => r.tokens.map((t) => t.height ?? 0)).filter((v) => v > 0);
  const h = median(heights) || 20;
  const lefts = new Map<PhotoColumnKey, number[]>();
  const rights = new Map<PhotoColumnKey, number[]>();
  const note = (key: PhotoColumnKey, left: number, right: number | null): void => {
    (lefts.get(key) ?? lefts.set(key, []).get(key))?.push(left);
    if (right !== null) (rights.get(key) ?? rights.set(key, []).get(key))?.push(right);
  };
  let yFirst = Infinity;
  let yLast = -Infinity;
  let shown = 0;
  for (const row of rows) {
    const toks = [...row.tokens].sort((a, b) => a.x - b.x);
    const money = toks.flatMap((t, i) => (MONEY_SHAPE.test(t.text.trim()) ? [i] : []));
    let found: { q: number; r: number; a: number } | null = null;
    // rate and amount are neighbouring money boxes; the rightmost pair that agrees with a quantity
    for (let m = money.length - 2; m >= 0 && !found; m--) {
      const r = money[m] as number;
      const a = money[m + 1] as number;
      const rate = normalizeUgxCell((toks[r] as PositionedTextToken).text) ?? 0;
      const amount = normalizeUgxCell((toks[a] as PositionedTextToken).text) ?? 0;
      if (rate <= 0 || amount <= 0) continue;
      for (let j = r - 1; j >= 0; j--) {
        const mm = DATA_QTY_LEAD.exec((toks[j] as PositionedTextToken).text);
        const q = mm?.[1] ? Number(mm[1]) : 0;
        if (q > 0 && Math.abs(q * rate - amount) <= Math.max(1, amount * 0.005)) {
          found = { q: j, r, a };
          break;
        }
      }
    }
    if (!found) continue;
    const before = toks.slice(0, found.q);
    const between = toks.slice(found.q + 1, found.r);
    // another layout: a money figure between the quantity and the rate, an expiry before the quantity
    if (between.some((t) => MONEY_SHAPE.test(t.text.trim()))) continue;
    if (before.some((t) => isExpiryBox(t.text))) continue;
    const serial = before.length > 1 && DATA_SERIAL.test((before[0] as PositionedTextToken).text);
    const name = serial ? before.slice(1) : before;
    if (
      name.length === 0 ||
      name
        .map((t) => t.text)
        .join('')
        .replace(/[^A-Za-z]/g, '').length < 2
    )
      continue;
    if (serial) {
      const t = before[0] as PositionedTextToken;
      note('serial', t.x, tokenRight(t));
    }
    note(
      'description',
      Math.min(...name.map((t) => t.x)),
      Math.max(...name.map((t) => tokenRight(t))),
    );
    const qt = toks[found.q] as PositionedTextToken;
    // a quantity box with a batch run into it shows where the column starts, not where it ends
    note('invoicedQty', qt.x, DATA_QTY_ONLY.test(qt.text) ? tokenRight(qt) : null);
    for (const t of between)
      note(isExpiryBox(t.text) ? 'expiryDate' : 'batchNo', t.x, tokenRight(t));
    const rt = toks[found.r] as PositionedTextToken;
    const at = toks[found.a] as PositionedTextToken;
    note('unitCostUgx', rt.x, tokenRight(rt));
    note('lineTotalUgx', at.x, tokenRight(at));
    for (const t of toks.slice(found.a + 1)) note('tax', t.x, tokenRight(t));
    yFirst = Math.min(yFirst, row.y);
    yLast = Math.max(yLast, row.y);
    shown += 1;
  }
  if (shown < DATA_MIN_ROWS) return null;
  // A column seen on only one or two rows (a stray box) is not a column.
  const present = DATA_ORDER.filter((k) => {
    const n = lefts.get(k)?.length ?? 0;
    if (k === 'description' || k === 'invoicedQty' || k === 'unitCostUgx' || k === 'lineTotalUgx')
      return n > 0;
    return n >= Math.max(2, Math.ceil(shown / 3));
  });
  const boundaries: number[] = [];
  for (let i = 0; i + 1 < present.length; i++) {
    const p = present[i] as PhotoColumnKey;
    const q = present[i + 1] as PhotoColumnKey;
    const pr = rights.get(p) ?? [];
    const ql = lefts.get(q) ?? [];
    let b: number;
    if (pr.length > 0) {
      const pMax = Math.max(...pr);
      const qMin = Math.min(...ql);
      // the middle of the gap between them; when boxes overlap (a long name, a misread box), the
      // middle between their usual edges
      b = pMax < qMin ? (pMax + qMin) / 2 : (median(pr) + median(ql)) / 2;
    } else {
      b = Math.min(...ql) - 0.5 * h;
    }
    if (boundaries.length > 0 && b <= (boundaries[boundaries.length - 1] as number)) return null;
    boundaries.push(b);
  }
  const columns: PxColumn[] = present.map((key, i) => ({
    key,
    xMin: i === 0 ? -Infinity : (boundaries[i - 1] as number),
    xMax: i === present.length - 1 ? Infinity : (boundaries[i] as number),
  }));
  return { columns, yFirst, yLast, rows: shown };
}

/**
 * Merges neighbouring lines of one side until there are `target` lines (or no merge is allowed): two
 * lines merge when they are within 0.6 of a line of each other and do not both hold a value in the
 * same column. The closest such pair goes first.
 */
function mergeFragmentLines(
  lines: readonly TextRow[],
  target: number,
  pitch: number,
  keyOf: (t: PositionedTextToken) => PhotoColumnKey,
): TextRow[] {
  const out = lines.map((l) => ({ y: l.y, tokens: [...l.tokens] }));
  if (!(pitch > 0)) return out;
  while (out.length > target) {
    let best = -1;
    let bestGap = Infinity;
    for (let i = 0; i + 1 < out.length; i++) {
      const a = out[i] as TextRow;
      const b = out[i + 1] as TextRow;
      const gap = b.y - a.y;
      if (gap > 0.6 * pitch || gap >= bestGap) continue;
      const ka = new Set(a.tokens.map(keyOf));
      if (b.tokens.some((t) => ka.has(keyOf(t)))) continue;
      best = i;
      bestGap = gap;
    }
    if (best < 0) break;
    const a = out[best] as TextRow;
    const b = out[best + 1] as TextRow;
    const merged = [...a.tokens, ...b.tokens];
    out.splice(best, 2, {
      y: (a.y * a.tokens.length + b.y * b.tokens.length) / merged.length,
      tokens: merged.sort((x, y) => x.x - y.x),
    });
  }
  return out;
}

const DP_FIRST_WEIGHT = 3; // how much more an offset of the first pair costs
const DP_FIRST_MAX = 0.75; // the first pair is at most this many lines off
const DP_WINDOW = 12; // pairs are at most this many lines apart on a side (a run of up to 11 lines is skipped)
const DP_MAX_JUMP = 0.6; // the offset changes by at most this many lines from one pair to the next
const DP_GAP = 0.6; // skipping a line costs this many lines of offset change
const DP_MAX_OFFSET = 2.5; // a name and its figures are never more than this many lines apart
const DP_MAX_MOVE = 2; // no token moves by more than this many lines from the row it was in

/**
 * Rows whose names and figures drift apart down the page (a bowed or curled photo, a skew one global
 * slope cannot undo): near the bottom a figure line sits closer to the name line above or below its
 * own, and clustering by height joins the wrong ones.
 *
 * Aligns the name lines (left side: serial, name, pack) with the figure lines (everything else) as two
 * sequences, in order, like a sequence alignment with gaps. A pair (name line i, figure line j) has an
 * offset dy = y(j) - y(i); drift makes that offset change slowly from pair to pair, so the cost of a pair
 * is how much its offset differs from the previous pair's (the first pair: from zero, because the header
 * slope has lined the top up), and a line left unmatched costs `DP_GAP` lines. Unequal counts are handled:
 * unmatched lines stay rows of their own, as with height clustering. Used only when the alignment
 * changes at least two rows of the height clustering, and never moves a token by more than
 * `DP_MAX_MOVE` lines; the rows it changed are flagged `moved` (shown amber).
 * Returns the new rows, or null to leave the rows as they are.
 */
export function alignRowsByDrift(
  rows: readonly TextRow[],
  start: number,
  columns: readonly PxColumn[],
  center: boolean,
  info?: { reason: string; merged?: number; moved?: number },
): TextRow[] | null {
  const refuse = (reason: string): null => {
    if (info) info.reason = reason;
    return null;
  };
  // The table ends at the first total or summary row. A match within the first three rows is a heading of
  // the page ("TAX INVOICE"), not the end of the table: the table starts after it.
  let end = rows.length;
  for (let i = start; i < rows.length; i++) {
    const text = rowText(rows[i] as TextRow);
    if (TOTAL_ROW.test(text) || SUMMARY_ROW.test(text)) {
      if (i - start < 3 && i + 1 < rows.length) {
        start = i + 1;
        continue;
      }
      end = i;
      break;
    }
  }
  const slice = rows.slice(start, end);
  if (slice.length < 4) return refuse('tooFewRows');
  const LEFT: ReadonlySet<PhotoColumnKey> = new Set(['serial', 'description', 'pack']);
  const left: PositionedTextToken[] = [];
  const right: PositionedTextToken[] = [];
  for (const r of slice) {
    for (const t of r.tokens) (LEFT.has(assignColumn(t, columns)) ? left : right).push(t);
  }
  if (left.length === 0 || right.length === 0) return refuse('noSides');
  let L = clusterTokensIntoRows(left, undefined, { center });
  let R = clusterTokensIntoRows(right, undefined, { center });
  if (L.length !== R.length) {
    // A fragment line (a figure that sits a little lower than the rest of its row, a serial number on
    // its own line) joins its neighbour when they do not both hold a value in the same column.
    const pitch0 = median(L.slice(1).map((r, i) => r.y - (L[i] as TextRow).y));
    const keyOf = (t: PositionedTextToken): PhotoColumnKey => assignColumn(t, columns);
    const before = L.length + R.length;
    if (L.length > R.length) L = mergeFragmentLines(L, R.length, pitch0, keyOf);
    else R = mergeFragmentLines(R, L.length, pitch0, keyOf);
    if (info) info.merged = before - (L.length + R.length);
  }
  if (L.length < 4 || R.length < 4) return refuse('tooFewLines');
  const pitch = median(L.slice(1).map((r, i) => r.y - (L[i] as TextRow).y));
  if (!(pitch > 0)) return refuse('noPitch');
  const n = L.length;
  const m = R.length;
  const dyOf = (i: number, j: number): number => (R[j] as TextRow).y - (L[i] as TextRow).y;
  const cost: number[][] = Array.from({ length: n }, () => new Array<number>(m).fill(Infinity));
  const prev: Array<Array<[number, number] | null>> = Array.from({ length: n }, () =>
    new Array<[number, number] | null>(m).fill(null),
  );
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const dy = dyOf(i, j);
      if (Math.abs(dy) > DP_MAX_OFFSET * pitch) continue;
      // The first pair is weighted 3x: drift builds up from the top, where the header slope has lined
      // the rows up, so a first pair a line off is far more likely a heading than the start of a drift.
      let best =
        Math.abs(dy) > DP_FIRST_MAX * pitch
          ? Infinity
          : (DP_FIRST_WEIGHT * Math.abs(dy)) / pitch + DP_GAP * (i + j);
      let from: [number, number] | null = null;
      for (let i2 = Math.max(0, i - DP_WINDOW); i2 < i; i2++) {
        for (let j2 = Math.max(0, j - DP_WINDOW); j2 < j; j2++) {
          const c0 = (cost[i2] as number[])[j2] as number;
          if (!Number.isFinite(c0)) continue;
          // drift is gradual: the offset of consecutive pairs never jumps. A jump of about a line is a
          // shift by one (a name-only line against a figures-only line), not drift.
          if (Math.abs(dy - dyOf(i2, j2)) > DP_MAX_JUMP * pitch) continue;
          const cand =
            c0 + Math.abs(dy - dyOf(i2, j2)) / pitch + DP_GAP * (i - i2 - 1 + (j - j2 - 1));
          if (cand < best) {
            best = cand;
            from = [i2, j2];
          }
        }
      }
      if (!Number.isFinite(best)) continue;
      (cost[i] as number[])[j] = best;
      (prev[i] as Array<[number, number] | null>)[j] = from;
    }
  }
  let bestEnd: [number, number] | null = null;
  let bestTotal = Infinity;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const c0 = (cost[i] as number[])[j] as number;
      if (!Number.isFinite(c0)) continue;
      const total = c0 + DP_GAP * (n - 1 - i + (m - 1 - j));
      if (total < bestTotal) {
        bestTotal = total;
        bestEnd = [i, j];
      }
    }
  }
  if (!bestEnd) return refuse('noMatches');
  const matches: Array<[number, number]> = [];
  for (let at: [number, number] | null = bestEnd; at; ) {
    matches.unshift(at);
    at = (prev[at[0]] as Array<[number, number] | null>)[at[1]] ?? null;
  }
  // Never fewer name-with-figures rows than the height clustering already had: a run of orphan lines
  // longer than the window cannot be crossed, and the shorter segment would be left unpaired.
  const bothSides = slice.filter(
    (r) =>
      r.tokens.some((t) => LEFT.has(assignColumn(t, columns))) &&
      r.tokens.some((t) => !LEFT.has(assignColumn(t, columns))),
  ).length;
  if (matches.length < bothSides) return refuse('fewerPairs');
  // The new rows, in reading order: unmatched lines stay rows of their own.
  const fresh: TextRow[] = [];
  let a = 0;
  let b = 0;
  const flush = (toL: number, toR: number): void => {
    const loose: TextRow[] = [
      ...L.slice(a, toL).map((r) => ({ y: r.y, tokens: [...r.tokens] })),
      ...R.slice(b, toR).map((r) => ({ y: r.y, tokens: [...r.tokens] })),
    ].sort((x, y) => x.y - y.y);
    fresh.push(...loose);
  };
  for (const [i, j] of matches) {
    flush(i, j);
    fresh.push({
      y: (L[i] as TextRow).y,
      tokens: [...(L[i] as TextRow).tokens, ...(R[j] as TextRow).tokens].sort((p, q) => p.x - q.x),
    });
    a = i + 1;
    b = j + 1;
  }
  flush(n, m);
  // Compare with the height clustering: how many rows are new, and how far does any token move?
  const oldOf = new Map<PositionedTextToken, number>();
  slice.forEach((r, i) => r.tokens.forEach((t) => oldOf.set(t, i)));
  let changed = 0;
  for (const r of fresh) {
    const from = new Set(r.tokens.map((t) => oldOf.get(t)));
    const same =
      from.size === 1 &&
      (slice[[...from][0] as number] as TextRow).tokens.length === r.tokens.length;
    if (!same) {
      changed += 1;
      r.moved = true;
    }
    for (const t of r.tokens) {
      const o = oldOf.get(t);
      if (o !== undefined && Math.abs(r.y - (slice[o] as TextRow).y) > DP_MAX_MOVE * pitch) {
        return refuse('movedTooFar');
      }
    }
  }
  if (changed < 2) return refuse('agrees');
  if (info) info.moved = changed;
  return [...rows.slice(0, start), ...fresh, ...rows.slice(end)];
}

/**
 * On a bowed grid the bottom of one column may be a whole line lower
 * than the next. Use the order within each column only if all the main
 * columns are complete, their pitches agree and the printed amounts
 * independently confirm the pairing. Otherwise keep the normal parser.
 */
function orderedGrid(
  tokens: readonly PositionedTextToken[],
  cols: PxColumn[],
  width: number,
): TextRow[] | null {
  const byKey = (key: PhotoColumnKey) => cols.find((c) => c.key === key);
  const batch = byKey('batchNo'),
    exp = byKey('expiryDate'),
    qty = byKey('invoicedQty'),
    rate = byKey('unitCostUgx'),
    amount = byKey('lineTotalUgx'),
    pack = byKey('pack');
  if (!batch || !exp || !qty || !rate || !amount || !byKey('description')) return null;
  if (!(batch.xMin < exp.xMin && exp.xMin < rate.xMin && rate.xMin < amount.xMin)) return null;
  if (
    pack
      ? !(exp.xMin < pack.xMin && pack.xMin < qty.xMin && qty.xMin < rate.xMin)
      : !(qty.xMin < batch.xMin && byKey('tax'))
  )
    return null;
  const cx = (t: PositionedTextToken) => t.x + (t.width ?? 0) / 2;
  const cy = (t: PositionedTextToken) => t.y + (t.height ?? 0) / 2;
  const sorted = [...tokens].sort((a, b) => cy(a) - cy(b));
  const dates = sorted.filter(
    (t) => assignColumn(t, cols) === 'expiryDate' && /^\d{1,4}[-/].{1,6}[-/=]\d{2,4}$/.test(t.text),
  );
  const n = dates.length,
    first = dates[0],
    last = dates[n - 1];
  if (n < 6 || !first || !last) return null;
  const pitch = (cy(last) - cy(first)) / (n - 1);
  if (
    pitch < 10 ||
    dates.some((t, i) => i && Math.abs(cy(t) - cy(dates[i - 1] ?? t) - pitch) > 0.45 * pitch)
  )
    return null;
  const band = sorted.filter(
    (t) => cy(t) >= cy(first) - pitch * 1.2 && cy(t) <= cy(last) + pitch * 1.2,
  );
  const batches = band.filter((t) => assignColumn(t, cols) === 'batchNo' && /\d/.test(t.text));
  const names = band.filter(
    (t) =>
      cx(t) < Math.min(batch.xMin, qty.xMin) &&
      (/[a-z]{2}/i.test(t.text) || /^[a-z0-9][. ]+[a-z][. ]+[a-z]\.?$/i.test(t.text)) &&
      !/^(?:description|brand name|no|item|tax invoice|total)\b/i.test(t.text),
  );
  const prices = band.filter((t) => cx(t) > rate.xMin && /^\d[\d,.]+$/.test(t.text));
  const rates = prices.filter((t) => cx(t) < amount.xMin + width * 0.02);
  const totals = prices.filter((t) => cx(t) >= amount.xMin + width * 0.02);
  const units = band.filter(
    (t) =>
      cx(t) >= qty.xMin + (pack ? width * 0.01 : 0) &&
      cx(t) < qty.xMax &&
      /^\d{1,5}(?:\.00)?\s*[a-z]{0,6}$/i.test(t.text),
  );
  const packs = pack
    ? band.filter(
        (t) => cx(t) >= pack.xMin && cx(t) < qty.xMin + width * 0.01 && /^\d+$/.test(t.text),
      )
    : [];
  if (
    [names, batches, units, rates, ...(pack ? [packs] : [])].some(
      (a) => a.length !== n || a.some((t, i) => Math.abs(cy(t) - cy(dates[i] ?? t)) > 1.25 * pitch),
    )
  )
    return null;
  // Keep each amount with the closest price. One missing box must not
  // shift all subsequent amounts. Never use a calculated total as evidence.
  const placed = new Map<number, PositionedTextToken>();
  for (const t of totals) {
    let j = -1,
      delta = pitch * 0.65;
    for (const [i, r] of rates.entries()) {
      const d = Math.abs(cy(t) - cy(r));
      if (d < delta) {
        delta = d;
        j = i;
      }
    }
    if (j >= 0) {
      if (placed.has(j)) return null;
      placed.set(j, t);
    }
  }
  let agree = 0;
  const result: TextRow[] = [];
  for (const [i, date] of dates.entries()) {
    const price = rates[i],
      unit = units[i],
      total = placed.get(i),
      name = names[i],
      lot = batches[i],
      size = packs[i];
    if (!price || !unit || !name || !lot || (pack && !size)) return null;
    if (
      total &&
      parseQty(quantityText(unit.text)).qty * (normalizeUgxCell(price.text) ?? 0) ===
        normalizeUgxCell(total.text)
    )
      agree++;
    const cells: PositionedTextToken[] = [];
    const add = (key: PhotoColumnKey, t: PositionedTextToken) => {
      const col = byKey(key);
      if (!col) return;
      const x = (Math.max(0, col.xMin) + Math.min(width, col.xMax)) / 2;
      cells.push({ ...t, x: x - 5, width: 10 });
    };
    add('description', name);
    add('invoicedQty', unit);
    add('batchNo', lot);
    add('expiryDate', date);
    if (size) add('pack', size);
    add('unitCostUgx', price);
    if (total) add('lineTotalUgx', total);
    result.push({ tokens: cells.sort((a, b) => a.x - b.x), moved: true, y: cy(date) });
  }
  return agree >= n * 0.85 ? result : null;
}

function isCompact(cols: PxColumn[]): boolean {
  return (
    cols.length === 4 &&
    cols[0]?.key === 'description' &&
    cols[1]?.key === 'invoicedQty' &&
    cols[2]?.key === 'unitCostUgx' &&
    cols[3]?.key === 'lineTotalUgx'
  );
}

/** A label may be stuck to its number, or have a single wrong character. */
function detailLabel(s: string): string | null {
  if (/^mfg\b/i.test(s)) return s;
  // A short label with a lost character is distinctive together with a colon.
  const lot = /^b[at][^\d:\s]{1,4}:\s*([a-z0-9-]*\d[a-z0-9-]*)$/i.exec(s)?.[1];
  if (lot) return 'batch ' + lot;
  const text = s.replace(/^\S{1,4}\s+(?=(?:batch|exp)\w*)/i, '');
  const first = /^([a-z]{3,7})(?=[^a-z]|$)/i.exec(text)?.[1];
  if (first) {
    for (const label of ['batch', 'expiry']) {
      if (editDistance(first.toLowerCase(), label) <= 1)
        return label + ' ' + text.slice(first.length);
    }
  }
  if (/^ex[pir]/i.test(text) && /\d/.test(text)) return text;
  return null;
}

// Some tables repeat the quantity below a priced line, alongside labelled batch
// and expiry details. They are not purchases. Keep those rows with their item.

function groupPrintedRows(
  rows: TextRow[],
  tableStart: number,
  cols: PxColumn[],
  details: Map<TextRow, NonNullable<ReturnType<typeof readDetails>>>,
): TextRow[] {
  const left = (r: TextRow) =>
    r.tokens
      .filter((t) => assignColumn(t, cols) === 'description')
      .map((t) => t.text)
      .join(' ');
  const priced = (r: TextRow) =>
    r.tokens.some(
      (t) =>
        ['unitCostUgx', 'lineTotalUgx', 'ignore'].includes(assignColumn(t, cols)) &&
        /\d.*\d.*\d/.test(t.text),
    );
  const filtered = rows.slice(0, tableStart);
  const compact = isCompact(cols);
  for (let i = tableStart; i < rows.length; i++) {
    let row = rows[i] as TextRow;
    // The name just below an isolated pair of prices may have missed the
    // height threshold. Only join fragments with complementary columns.
    const next = rows[i + 1];
    if (
      next &&
      priced(row) &&
      !left(row) &&
      !priced(next) &&
      /[a-z]{3}/i.test(left(next)) &&
      !detailLabel(left(next)) &&
      next.y - row.y < 0.85 * median(row.tokens.map((t) => t.height ?? 14)) &&
      next.tokens.every((t) => ['description', 'serial'].includes(assignColumn(t, cols)))
    ) {
      row = { ...row, tokens: [...next.tokens, ...row.tokens], moved: true };
      i++;
    }
    filtered.push(row);
    if (!priced(row) || !/[a-z]{3}/i.test(left(row))) continue;
    const h = median(row.tokens.map((t) => t.height ?? 14));
    const wrapped = rows[i + 1],
      meta = rows[i + 2];
    if (
      wrapped &&
      meta &&
      !priced(wrapped) &&
      !priced(meta) &&
      wrapped.y - row.y < 1.8 * h &&
      meta.y - wrapped.y < 1.8 * h &&
      wrapped.tokens.every((t) => assignColumn(t, cols) === 'description') &&
      /^bat(?:ch)?\s*:/i.test(rowText(meta))
    ) {
      const b = /^bat(?:ch)?\s*:\s*([a-z0-9-]+)\b/i.exec(rowText(meta))?.[1];
      const e = /\bexp(?:iry)?\s*:\s*([0-9./-]+)/i.exec(rowText(meta))?.[1];
      if (b && e && normalizeExpiry(e)) {
        const full = { ...row, tokens: [...row.tokens, ...wrapped.tokens], moved: true };
        filtered[filtered.length - 1] = full;
        details.set(full, { batch: b, expiry: e, quantity: 0, multiple: false });
        i += 2;
        continue;
      }
    }
    if (compact && !detailLabel(left(rows[i + 1] ?? row))) {
      const more: PositionedTextToken[] = [];
      while (i + 1 < rows.length && more.length < 4) {
        const candidate = rows[i + 1] as TextRow;
        if (
          candidate.y - (rows[i] as TextRow).y > 1.6 * h ||
          !left(candidate) ||
          candidate.tokens.some((t) => assignColumn(t, cols) !== 'description') ||
          TOTAL_ROW.test(left(candidate)) ||
          TABLE_END_ROW.test(left(candidate)) ||
          SUMMARY_ROW.test(left(candidate))
        )
          break;
        more.push(...candidate.tokens);
        i++;
      }
      if (more.length)
        filtered[filtered.length - 1] = { ...row, tokens: [...row.tokens, ...more], moved: true };
      continue;
    }
    const extra: TextRow[] = [];
    const labels: string[] = [];
    for (let j = i + 1; j < rows.length; j++) {
      const r = rows[j] as TextRow;
      const prev = rows[j - 1] as TextRow;
      if (priced(r) || r.y - prev.y > 1.9 * h || extra.length >= 12 || TOTAL_ROW.test(rowText(r)))
        break;
      let label = detailLabel(left(r));

      // A broken expiry label after a batch can still be read from the dated
      // suffix. A manufacture label or a second batch is never an expiry.
      if (!label && labels.length === 1 && /^batch/i.test(labels[0] ?? '')) {
        const date = /^(?:\S{1,3}\s+)?e[^\d\s]{2,7}[: ]*([\d].+)$/i.exec(left(r))?.[1];
        if (date && (normalizeExpiry(date) || printedExpiry(date))) label = 'expiry ' + date;
      }
      const after = rows[j + 1];
      if (
        !label &&
        !labels.length &&
        details.size &&
        after &&
        !priced(after) &&
        /^exp/i.test(detailLabel(left(after)) ?? '') &&
        !/mfg|date/i.test(left(r))
      ) {
        const code = /^(?:\S{1,3}\s+)?[a-z]{4,6}[: ]+([a-z0-9-]{3,})$/i.exec(left(r))?.[1];
        if (
          code &&
          /\d/.test(code) &&
          r.tokens.some((t) => assignColumn(t, cols) === 'invoicedQty')
        )
          label = 'batch ' + code;
      }
      if (!label) break;
      extra.push(r);
      labels.push(label);
    }
    const info = readDetails(labels);
    if (info) {
      if (!info.multiple) {
        const qty = extra.flatMap((r) =>
          r.tokens.filter((t) => assignColumn(t, cols) === 'invoicedQty'),
        );
        if (qty.length === 1 && qty[0]) info.quantity = parseQty(quantityText(qty[0].text)).qty;
      }
      details.set(row, info);
      i += extra.length;
    }
  }
  return filtered;
}

/** Restore cells merged by OCR or pushed over the next column boundary. */
function regroupFigures(
  cols: PxColumn[],
  buckets: Map<PhotoColumnKey, PositionedTextToken[]>,
  qtyRaw: string,
  costRaw: string,
  amountRaw: string,
  expRaw: string,
) {
  let regrouped = false;

  const merged = /^(\d{1,2}[- ]?[a-z]{3,4}[- ]?\d{4})[^\d]?(\d{1,5}(?:\.00)?\s*[a-z]{2,6})$/i.exec(
    expRaw,
  );
  if (!qtyRaw && merged?.[1] && merged[2] && normalizeExpiry(merged[1])) {
    expRaw = merged[1];
    qtyRaw = merged[2];
    regrouped = true;
  }
  // A stray marginal mark can land beyond the amount. Keep the printed money box.
  const amounts = buckets.get('lineTotalUgx') ?? [];
  if (!cols.some((c) => c.key === 'lineTotalUgx') && costRaw && qtyRaw) {
    const ignored = (buckets.get('ignore') ?? []).filter((t) => MONEY_SHAPE.test(t.text));
    if (ignored.length === 1 && ignored[0]) {
      amountRaw = ignored[0].text;
      regrouped = true;
    }
  }
  if (
    amounts.length > 1 &&
    amounts[0] &&
    MONEY_SHAPE.test(amounts[0].text.replace(/(\.\d\d)\d$/, '$1')) &&
    amounts
      .slice(1)
      .every(
        (t) =>
          t.text.length <= 3 &&
          t.x > tokenRight(amounts[0] as PositionedTextToken) + (t.height ?? 14),
      )
  ) {
    amountRaw = amounts[0].text;
    regrouped = true;
  }
  // A per-unit suffix can have a stray digit from the column rule.
  // Only accept a single joined price and unit when the printed quantity
  // and total confirm the price exactly.
  if (qtyRaw && amountRaw && !normalizeUgxCell(priceText(costRaw))) {
    const qty = parseQty(quantityText(qtyRaw)).qty;
    const total = normalizeUgxCell(amountRaw);
    const candidates = costRaw ? [costRaw] : (buckets.get('ignore') ?? []).map((t) => t.text);
    const verified = candidates
      .map(
        (s) =>
          /^(\d[\d,.]*[.,]\d{2})[^a-z\d]{0,2}([a-z]\d?[a-z]{2,5}\d?)[^a-z\d]{0,2}$/i.exec(s)?.[1],
      )
      .filter((v) => v && qty && total && qty * (normalizeUgxCell(v) ?? 0) === total);
    if (verified.length === 1 && verified[0]) {
      costRaw = verified[0];
      regrouped = true;
    }
  }
  const ignoredRate = (buckets.get('ignore') ?? []).filter((t) =>
    /^(?:\d{2,}|\d[\d,.]*[.,]\d{2})$/.test(priceText(t.text)),
  );
  if (!costRaw && ignoredRate.length === 1 && ignoredRate[0] && amountRaw && qtyRaw) {
    const rate = priceText(ignoredRate[0].text);
    const agrees =
      parseQty(quantityText(qtyRaw)).qty * (normalizeUgxCell(rate) ?? 0) ===
      normalizeUgxCell(amountRaw);
    if (agrees || MONEY_SHAPE.test(rate)) {
      costRaw = ignoredRate[0].text;
      regrouped = true;
    }
  }
  const pair = /^(\d{1,5}(?:\.00)?\s*[a-z]{2,6})[^\da-z]?(\d[\d,.]*[.,]\d{2})$/i.exec(costRaw);
  if (!qtyRaw && pair?.[1] && pair[2]) {
    qtyRaw = pair[1];
    costRaw = pair[2];
    regrouped = true;
  }
  if (
    !costRaw &&
    amounts.length === 2 &&
    amounts.every((t) => MONEY_SHAPE.test(t.text)) &&
    parseQty(quantityText(qtyRaw)).qty * (normalizeUgxCell(amounts[0]?.text ?? '') ?? 0) ===
      normalizeUgxCell(amounts[1]?.text ?? '')
  ) {
    costRaw = amounts[0]?.text ?? '';
    amountRaw = amounts[1]?.text ?? '';
    regrouped = true;
  }
  if (
    isCompact(cols) &&
    (!qtyRaw || !costRaw || !amountRaw || /\d\s+\d/.test([qtyRaw, costRaw, amountRaw].join('|')))
  ) {
    const split = receiptFigures(qtyRaw + costRaw + amountRaw);
    if (split) {
      qtyRaw = split.qty;
      costRaw = split.rate;
      amountRaw = split.amount;
      regrouped = true;
    }
  }

  return { qtyRaw, costRaw, amountRaw, expRaw, regrouped };
}

function parsePage(
  tokens: readonly PositionedTextToken[],
  sourceTier: 'T0_PDF' | 'T1_OCR',
  pageWidth: number,
  options: ReconstructOptions,
  carry: PhotoColumnLayout | null,
  widthEstimated = false,
): PageParse {
  const flags: ReconstructFlags = { ...NO_RECONSTRUCT_FLAGS, ...options.flags };
  const printed = flags.printedRows && sourceTier === 'T1_OCR' && !options.columnOverride;
  let recoveredColumns = false;
  let rowTokens = tokens;
  if (printed) {
    // Repair a header only in a narrow band around a rate heading. Do this before
    // estimating slope: on a tilted sheet the description may be a row higher.
    const rates = tokens.filter((t) => /^(?:(?:net )?rate|unit price)$/i.test(t.text));
    rowTokens = tokens.map((t) => {
      if (t.text.length > 26 || !rates.some((r) => Math.abs(r.y - t.y) < 2.5 * (r.height ?? 14)))
        return t;
      const word = t.text
        .toLowerCase()
        .replace(/^s\S?\s+/, '')
        .replace(/\s+of\s+goods$/, '');
      if (/^(?:(?:brand )?name|goods desc)$/i.test(word) && t.x < pageWidth / 2) {
        recoveredColumns = true;
        return { ...t, text: 'description' };
      }
      if (/^curr$/i.test(word)) return { ...t, text: 'per' };
      const receipt =
        /^d/i.test(word) &&
        tokens.some(
          (q) => /^qty$/i.test(q.text) && q.x > t.x && Math.abs(q.y - t.y) < (t.height ?? 14),
        );
      const match = ['quantity', 'amount', 'description'].find(
        (w) => word !== w && editDistance(w, word) <= (w === 'description' && receipt ? 4 : 1),
      );
      if (!match) return t;
      recoveredColumns = true;
      return { ...t, text: match };
    });
  }
  let slopeBucket = 'none';
  let slopeVaries = false;
  if (sourceTier === 'T1_OCR') {
    // The header keywords (one row, spread across the page) give the slope when a header is there;
    // otherwise the neighbouring-token estimate.
    const forSlope =
      printed && !tokens.some((t) => /description/i.test(t.text)) ? rowTokens : tokens;
    const single =
      estimateHeaderSlope(forSlope, headerWordGroups(flags)) ?? estimateRowSlope(tokens);
    // A bent sheet: the rows tilt more at one end of the table than the other, and one slope would
    // pull the names and the figures a row apart further down (part of the 2e cleanup).
    const field = flags.cleanup ? estimateSlopeField(rowTokens, single) : null;
    const slope = field ? median(field.bands.map((b) => b.slope)) : single;
    if (field) {
      rowTokens = unskewTokensByField(rowTokens, field);
      slopeVaries = true;
    } else if (slope !== null) {
      rowTokens = unskewTokens(rowTokens, slope);
    }
    if (slope !== null) {
      const deg = Math.abs((Math.atan(slope) * 180) / Math.PI);
      slopeBucket = deg < 0.5 ? '<0.5' : deg < 1 ? '0.5-1' : deg < 2 ? '1-2' : '2+';
    }
  }
  let rows = clusterTokensIntoRows(rowTokens, undefined, { center: sourceTier === 'T1_OCR' });
  const headerInfo: HeaderInfo = {
    status: 'none',
    bestKeys: 0,
    twoLineCandidate: false,
    missing: [],
    extraWords: [],
  };
  let header = detectHeaderRowAndColumns(rows, headerInfo, headerWordGroups(flags));
  if (
    printed &&
    header &&
    carry &&
    !header.columns.some((c) => c.key === 'description') &&
    header.columns[0]?.key === 'batchNo' &&
    carry.columns.some((c) => c.key === 'description')
  ) {
    const first = header.columns[0];
    const x = rows[header.headerRowIndex]?.tokens.find((t) => /^batch$/i.test(t.text))?.x;
    if (x) {
      first.xMin = x - 0.03 * pageWidth;
      header.columns.unshift({ key: 'description', xMin: -pageWidth, xMax: first.xMin });
      recoveredColumns = true;
    }
  }
  if (printed && header && !header.columns.some((c) => c.key === 'invoicedQty')) {
    // A two-line heading, "Billed" above "Qty", "Item" above "Description".
    const idx = header.headerRowIndex;
    const top = rows[idx];
    const next = rows[idx + 1];
    const billed = top?.tokens.find((t) => /^billed$/i.test(t.text));
    const qty = next?.tokens.find((t) => /^qty\.?$/i.test(t.text));
    if (
      top &&
      next &&
      billed &&
      qty &&
      next.y - top.y <= 2.4 * (billed.height ?? 14) &&
      qty.x < tokenRight(billed) &&
      tokenRight(qty) > billed.x
    ) {
      const combined = detectHeaderRowAndColumns(
        [{ y: top.y, tokens: [...top.tokens, qty] }],
        headerInfo,
        headerWordGroups(flags),
      );
      if (combined) {
        header = { ...combined, headerRowIndex: idx + 1 };
        recoveredColumns = true;
      }
    }
  }
  // A broken heading may have a name and two money columns, but no quantity.
  // Only replace it if at least three rows independently establish the columns.
  let inferred: DataColumns | null = null;
  if (
    printed &&
    flags.dataColumns &&
    !carry &&
    !options.template &&
    (!header || !header.columns.some((c) => c.key === 'invoicedQty'))
  ) {
    inferred = inferColumnsFromData(rows.map((r) => ({ ...r, tokens: figureTokens(r.tokens) })));
    if (inferred) {
      header = null;
      recoveredColumns = true;
    }
  }

  // Which columns to use.
  let layout: PhotoColumnLayout | null = null;
  let columns: PxColumn[] | null = null;
  let snapStatus: string | null = null;
  let dataColumns: DataColumns | null = null;
  if (options.columnOverride) {
    layout = { ...options.columnOverride, source: 'override' };
  } else if (header && header.distinctKeys >= 4) {
    layout = {
      version: 1,
      columns: toFractions(header.columns, pageWidth),
      source: 'header',
      refWidth: pageWidth,
      refEstimated: widthEstimated,
    };
  } else if (carry) {
    // Columns found on an earlier page of this invoice: later pages rarely repeat the header (always on).
    layout = { ...carry, source: 'carry' };
  } else if (flags.layoutMemory && options.template) {
    layout = { ...options.template, source: 'template' };
  } else if (header) {
    layout = { version: 1, columns: toFractions(header.columns, pageWidth), source: 'header' };
  } else if (flags.dataColumns) {
    dataColumns = inferred ?? inferColumnsFromData(rows);
    if (dataColumns) {
      layout = { version: 1, columns: toFractions(dataColumns.columns, pageWidth), source: 'data' };
    }
  }
  if (layout) {
    columns =
      layout.source === 'header'
        ? (header?.columns ?? fromFractions(layout.columns, pageWidth))
        : layout.source === 'data' && dataColumns
          ? dataColumns.columns
          : layout.source === 'carry' && layout.refWidth && widthEstimated && layout.refEstimated
            ? // Same pixel positions as on the page the header was read on. When the page width is only
              // the reach of the tokens, a continuation page's "width" can be the reach of its totals text, not the table: scaling by it moves the
              // rate and amount columns. Only a clearly different photo size is scaled.
              fromFractions(
                layout.columns,
                Math.abs(pageWidth / layout.refWidth - 1) <= SAME_SCALE
                  ? layout.refWidth
                  : pageWidth,
              )
            : fromFractions(layout.columns, pageWidth);
    if (
      flags.cleanup &&
      (layout.source === 'carry' || layout.source === 'template') &&
      !(
        printed &&
        layout.source === 'carry' &&
        columns.some((c) => c.key === 'tax') &&
        columns.some((c) => c.key === 'expiryDate')
      )
    ) {
      const info = { status: 'none' };
      columns = snapColumnsToData(columns, rowTokens, info);
      snapStatus = info.status;
    }
  }
  // A header row exists only when the header was read on this page; with a template or carried
  // columns the table can start anywhere on the page.
  const pageHeader = header;
  const headerRowIndex = pageHeader && layout?.source === 'header' ? pageHeader.headerRowIndex : -1;
  const hasHeaderRow =
    headerRowIndex >= 0 || (pageHeader !== null && layout?.source === 'override');
  let tableStart = hasHeaderRow && pageHeader ? pageHeader.headerRowIndex + 1 : 0;
  // Columns worked out from the figures: the table is the run of rows that showed them, plus a
  // neighbouring row that also has a name and a money figure (a row whose figures did not agree).
  // The rows above it (the title, a page number) and below it (totals, tax table, footer) are not.
  let tableEndY = Infinity;
  if (layout?.source === 'data' && dataColumns) {
    const dc = dataColumns;
    const h =
      median(rows.flatMap((r) => r.tokens.map((t) => t.height ?? 0)).filter((v) => v > 0)) || 20;
    const tol = 0.6 * h;
    const pitch = dc.rows > 1 ? (dc.yLast - dc.yFirst) / (dc.rows - 1) : 2 * h;
    const lineLike = (r: TextRow): boolean =>
      r.tokens.some((t) => MONEY_SHAPE.test(t.text.trim())) &&
      rowText(r).replace(/[^A-Za-z]/g, '').length >= 3;
    const first = rows.findIndex((r) => r.y >= dc.yFirst - tol);
    tableStart = first < 0 ? rows.length : first;
    while (tableStart > 0) {
      const prev = rows[tableStart - 1] as TextRow;
      const cur = rows[tableStart] as TextRow;
      if (cur.y - prev.y > 2.5 * pitch || !lineLike(prev)) break;
      tableStart -= 1;
    }
    tableEndY = dc.yLast + tol;
    for (const r of rows) {
      if (r.y <= tableEndY) continue;
      if (r.y - tableEndY > 2.5 * pitch || !lineLike(r)) break;
      tableEndY = r.y + tol;
    }
  }
  let rowsPairedByOrder = false;
  let orderRefusedReason = '';
  let fragmentsMerged = 0;
  let rowsMoved = 0;
  const details = new Map<TextRow, NonNullable<ReturnType<typeof readDetails>>>();
  if (
    printed &&
    columns &&
    hasHeaderRow &&
    columns.some((c) => c.key === 'description') &&
    !columns.some((c) => c.key === 'batchNo' || c.key === 'expiryDate')
  ) {
    rows = groupPrintedRows(rows, tableStart, columns, details);
  }
  const grid =
    printed && columns && (hasHeaderRow || layout?.source === 'carry')
      ? orderedGrid(tokens, columns, pageWidth)
      : null;
  if (grid) {
    const tail = rows.findIndex(
      (r, i) => i >= tableStart && (TOTAL_ROW.test(rowText(r)) || TABLE_END_ROW.test(rowText(r))),
    );
    rows = [...rows.slice(0, tableStart), ...grid, ...(tail >= 0 ? rows.slice(tail) : [])];
  }
  const crossCodes =
    grid?.some((r) =>
      r.tokens.some(
        (t) => assignColumn(t, columns ?? []) === 'batchNo' && /^\d+x\d+[a-z]$/i.test(t.text),
      ),
    ) ?? false;
  const dense =
    printed &&
    columns &&
    columns.some((c) => c.key === 'tax') &&
    columns.some((c) => c.key === 'expiryDate') &&
    columns.some((c) => c.key === 'batchNo');
  if (flags.cleanup && sourceTier === 'T1_OCR' && columns && !details.size && !grid) {
    // rows up to the header row stay as they are (the supplier, invoice number and date scan reads them)
    const pairFrom = pageHeader ? Math.max(tableStart, pageHeader.headerRowIndex + 1) : tableStart;
    const pairInfo: { reason: string; merged?: number; moved?: number } = { reason: '' };
    const paired = alignRowsByDrift(rows, pairFrom, columns, true, pairInfo);
    orderRefusedReason = pairInfo.reason;
    fragmentsMerged = pairInfo.merged ?? 0;
    if (paired) {
      rows = paired;
      rowsPairedByOrder = true;
      rowsMoved = pairInfo.moved ?? 0;
    }
  }

  let supplierName = '';
  let invoiceNo = '';
  let invoiceDate: string | null = null;
  let declaredTotal: PageParse['declaredTotal'] = null;

  const headerEnd = pageHeader
    ? pageHeader.headerRowIndex
    : Math.min(rows.length, 8, layout?.source === 'data' ? tableStart : rows.length);
  let supplierSearchDone = false;
  for (let i = 0; i < headerEnd; i++) {
    const row = rows[i];
    if (!row) continue;
    const lineText = rowText(row);
    // The buyer's block: the names under it are the buyer's, not the supplier's.
    if (BUYER_LABEL.test(lineText)) supplierSearchDone = true;
    if (
      !supplierName &&
      !supplierSearchDone &&
      lineText.replace(/[^A-Za-z]/g, '').length >= 5 &&
      !looksLikeItemRow(row)
    ) {
      if (!NOT_A_SUPPLIER.test(lineText)) supplierName = lineText;
      else supplierName = companyAtRowStart(row);
    }
    if (!invoiceNo) {
      for (const re of INVOICE_NO_PATTERNS) {
        const m = re.exec(lineText);
        if (m?.[1] && /\d/.test(m[1])) {
          invoiceNo = m[1].trim().replace(/[.-]+$/, '');
          break;
        }
      }
      if (!invoiceNo) {
        const below = valueBelow(
          rows,
          i,
          /invoice\s*no|inv\.?\s*no|bill\s*no/i,
          /([A-Z0-9][A-Z0-9/_.-]{2,})/i,
        );
        if (below && /\d/.test(below)) invoiceNo = below;
      }
    }
    if (!invoiceDate) {
      const m = new RegExp(`DATE[D]?\\s*[:：-]?\\s*${DATE_VALUE}`, 'i').exec(lineText);
      if (m?.[1]) invoiceDate = normalizeInvoiceDate(m[1].replace(/[,\s]+/g, '-'));
      if (!invoiceDate) {
        const below = valueBelow(rows, i, /^dated?$|invoice\s*date/i, new RegExp(DATE_VALUE, 'i'));
        if (below) invoiceDate = normalizeInvoiceDate(below.replace(/[,\s]+/g, '-'));
      }
    }
  }

  const lines: DraftInvoiceLine[] = [];
  const confidences: CellConfidence[] = [];
  const fit: Array<boolean | null> = [];
  // Rows of a header-less page that have no rate although the columns include one: kept aside, see below.
  const rateless: boolean[] = [];
  const stats: PageStats = {
    source: layout?.source ?? null,
    rows: 0,
    droppedNoFigures: 0,
    droppedNoName: 0,
    withRate: 0,
    agreeing: 0,
    snap: snapStatus,
    descOnly: 0,
    figuresOnly: 0,
    nameAndFigures: 0,
    qtyCellEmpty: 0,
    qtyCellNoDigits: 0,
    slope: slopeBucket,
    slopeVaries,
    header: headerInfo,
    pairedByOrder: rowsPairedByOrder,
    qtyFromName: 0,
    qtyEmptyNameEndsInNumber: 0,
    qtyEmptyBatchStartsWithNumber: 0,
    qtyFromBatchCell: 0,
    qtyBatchNoSplit: 0,
    qtyBatchNoRateAmount: 0,
    qtyBatchNoArithmetic: 0,
    qtyBatchNotBatchShaped: 0,
    qtyBatchRestShapes: {},
    orderRefused: orderRefusedReason,
    fragmentsMerged,
    rowsMoved,
    fitRejected: false,
    lines: 0,
  };
  let templateRejected = false;

  if (columns) {
    const cols = columns;
    // Past the last line ("Amount Chargeable (in words)", or below the rows a header-less page's
    // columns came from) no row is a line, but a printed TOTAL may still follow: keep looking for it.
    let linesEnded = false;
    for (let i = tableStart; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      if (row.y > tableEndY) linesEnded = true;
      const fullLine = rowText(row);

      // Footer total line
      if (TOTAL_ROW.test(fullLine)) {
        const totalMatch = /(?:UGX|USH|SHS?)?\s*[:：]?\s*([\d,]+(?:\.\d+)?)/i.exec(
          fullLine.replace(/^.*?(?:TOTAL|PAYABLE)\b/i, ''),
        );
        const value = totalMatch?.[1]
          ? (normalizeUgxCell(totalMatch[1]) ?? normalizeUgx(totalMatch[1]))
          : null;
        if (value !== null && value > 0) {
          declaredTotal = { value, final: FINAL_TOTAL_ROW.test(fullLine) };
        }
        // A plain "TOTAL" under the table ends it (the rows below are tax and bank details).
        break;
      }

      // "Amount Chargeable (in words)" ends the lines: the rows below are the tax table and notes.
      if (TABLE_END_ROW.test(fullLine)) linesEnded = true;
      if (printed && /^order value\b/i.test(fullLine)) linesEnded = true;
      if (linesEnded) continue;

      // Skip intermediate summary rows (SUBTOTAL, VAT, TAX, DISCOUNT, BALANCE DUE)
      if (SUMMARY_ROW.test(fullLine)) {
        continue;
      }

      const buckets = new Map<PhotoColumnKey, PositionedTextToken[]>();
      for (const rawTok of row.tokens) {
        // A box that reaches over a column boundary ("ZEDOCEF 250 TABS 5 Pkt": two cells read as one)
        // is split at the boundary when the part in the right-hand column is a figure.
        for (const tok of splitAcrossColumns(rawTok, cols, row.tokens)) {
          const colKey = assignColumn(tok, cols);
          const list = buckets.get(colKey);
          if (list) list.push(tok);
          else buckets.set(colKey, [tok]);
        }
      }

      const textOf = (k: PhotoColumnKey): string =>
        (buckets.get(k) ?? [])
          .map((t) => t.text)
          .join(' ')
          .trim();
      const confOf = (k: PhotoColumnKey, parsedOk: boolean): number => {
        const list = buckets.get(k) ?? [];
        if (list.length === 0) return parsedOk ? 0.85 : 0.4;
        const minConf = list.reduce(
          (m, t) => Math.min(m, t.confidence ?? (sourceTier === 'T0_PDF' ? 1 : 0.85)),
          1,
        );
        return parsedOk ? minConf : Math.min(minConf, 0.55);
      };

      // The batch box sits inside the qty column (the columns drift down the photo) beside the qty
      // box, and the batch column is empty: move it, only when the qty left over agrees with the
      // rate and amount. Shown amber.
      let batchFromQtyCell = false;
      if (flags.cleanup && (buckets.get('batchNo') ?? []).length === 0) {
        let inQty = [...(buckets.get('invoicedQty') ?? [])].sort((a, b) => a.x - b.x);
        // One box "40 Unt 480317" wholly inside the qty column: the same check, but the tail must
        // read as a batch on its own (letters with digits, or 5 to 7 digits) and the row needs an
        // expiry, since nothing about the box's position says it reached the batch column.
        const one = inQty.length === 1 ? QTY_WORD_TAIL.exec(inQty[0]?.text ?? '') : null;
        if (one?.[1] && one[2] && inQty[0] && looksLikeBatch(one[2]) && textOf('expiryDate')) {
          const t0 = inQty[0];
          const share = one[1].length / t0.text.length;
          const w = t0.width ?? 0;
          inQty = [
            { ...t0, text: one[1], width: Math.max(10, w * share) },
            { ...t0, text: one[2], x: t0.x + w * share, width: Math.max(10, w * (1 - share)) },
          ];
        }
        const last = inQty[inQty.length - 1];
        const rest = inQty.slice(0, -1);
        if (last && rest.length > 0) {
          const lead = rest
            .map((t) => t.text)
            .join(' ')
            .trim();
          const q = parseQty(lead).qty;
          const r = normalizeUgxCell(textOf('unitCostUgx')) ?? 0;
          const a = normalizeUgxCell(textOf('lineTotalUgx')) ?? 0;
          if (
            QTY_LEAD.test(lead) &&
            last.x >= Math.max(...rest.map((t) => tokenRight(t))) - 2 &&
            isBatchShaped(last.text) &&
            q > 0 &&
            r > 0 &&
            a > 0 &&
            Math.abs(q * r - a) <= Math.max(1, a * 0.005)
          ) {
            buckets.set('invoicedQty', rest);
            buckets.set('batchNo', [last]);
            batchFromQtyCell = true;
          }
        }
      }

      let description = textOf('description');
      let nameChanged = false;
      if (grid && /^0[. ]+[a-z][. ]+[a-z]\.?$/i.test(description)) {
        description = description.replace(/^0/, 'O').replace(/\s+/g, '.');
        nameChanged = true;
      }
      if (printed && columns.some((c) => c.key === 'batchNo')) {
        const parts = buckets.get('description') ?? [];
        if (
          !cols.some((c) => c.key === 'serial') &&
          new RegExp('^' + String(lines.length + 1) + '\\s+[a-z]', 'i').test(description) &&
          parts[0] &&
          parts[0].x < pageWidth * 0.12
        ) {
          description = description.replace(/^\d+\s+/, '');
          nameChanged = true;
        }
        const more = rows[i + 1];
        if (
          !description &&
          more &&
          more.tokens.length === 1 &&
          more.tokens[0] &&
          assignColumn(more.tokens[0], cols) === 'description' &&
          /[a-z]{3}/i.test(rowText(more)) &&
          !TOTAL_ROW.test(rowText(more)) &&
          !TABLE_END_ROW.test(rowText(more)) &&
          more.y - row.y < 0.9 * median(row.tokens.map((t) => t.height ?? 14))
        ) {
          description = rowText(more);
          nameChanged = true;
          i++;
        } else if (
          more &&
          more.tokens.every((t) => assignColumn(t, cols) === 'description') &&
          /^\d+x\d+/i.test(rowText(more)) &&
          more.y - row.y < 1.6 * median(row.tokens.map((t) => t.height ?? 14))
        ) {
          description += ' ' + rowText(more);
          nameChanged = true;
          i++;
        }
        if (
          parts.length > 1 &&
          /^\d+[a-z]?\d*$/i.test(parts[0]?.text ?? '') &&
          /[a-z]{3}/i.test(parts[1]?.text ?? '')
        ) {
          description = parts
            .slice(1)
            .map((t) => t.text)
            .join(' ');
          nameChanged = true;
        }
        const endPart = parts[parts.length - 1];
        if (
          endPart &&
          !textOf('batchNo') &&
          /[a-z]/i.test(description) &&
          /\s\d{5,}$/.test(description) &&
          textOf('expiryDate') &&
          parts.length > 0
        ) {
          const m = /^(.+\s\d{2,4})\s(\d{5,})$/.exec(description);
          if (
            m?.[1] &&
            m[2] &&
            tokenRight(endPart) > (cols.find((c) => c.key === 'batchNo')?.xMin ?? Infinity)
          ) {
            description = m[1];
            nameChanged = true;
            buckets.set('batchNo', [{ ...endPart, text: m[2], confidence: 0.6 }]);
          }
        }
        if (!description && /^[a-z0-9][. ]+[a-z][. ]+[a-z]\.?$/i.test(textOf('serial'))) {
          description = textOf('serial');
          nameChanged = true;
        }
      }
      const packRaw = textOf('pack');
      let batchRaw = textOf('batchNo');
      const detail = details.get(row);
      if (detail?.batch) batchRaw = detail.batch;
      let expRaw = detail?.expiry || textOf('expiryDate');
      let qtyRaw = textOf('invoicedQty');
      if (flags.cleanup) {
        const sp = splitQtyBatch(qtyRaw, batchRaw);
        qtyRaw = sp.qty;
        batchRaw = sp.batch;
      }
      let costRaw = textOf('unitCostUgx');
      let amountRaw = textOf('lineTotalUgx');
      let regrouped = false;
      if (printed) {
        ({ qtyRaw, costRaw, amountRaw, expRaw, regrouped } = regroupFigures(
          cols,
          buckets,
          qtyRaw,
          costRaw,
          amountRaw,
          expRaw,
        ));
      }
      if (detail?.multiple) {
        batchRaw = '';
        expRaw = detail.expiry;
      }
      if (dense && !amountRaw && qtyRaw && costRaw) {
        const ext = (buckets.get('tax') ?? []).filter((t) => MONEY_SHAPE.test(t.text));
        if (
          ext.length === 1 &&
          ext[0] &&
          normalizeUgxCell(ext[0].text) === parseQty(qtyRaw).qty * (normalizeUgxCell(costRaw) ?? 0)
        ) {
          amountRaw = ext[0].text;
          regrouped = true;
        }
      }
      const rateText = printed ? priceText(costRaw) : costRaw;
      // The qty cell is empty but the name ends with "5 Pkt": the box was read as part of the name (or
      // the name box ran over the qty column). Needs an explicit unit word, never a bare number
      // ("... 250 TABS" is a strength). The quantity is shown amber.
      let qtyFromName = false;
      if (flags.cleanup && qtyRaw === '' && (costRaw || amountRaw)) {
        const nr = normalizeUgxCell(costRaw) ?? 0;
        const na = normalizeUgxCell(amountRaw) ?? 0;
        const m = NAME_ENDS_WITH_QTY.exec(description);
        const nq = m?.[2] ? Number(m[2]) : 0;
        // only when qty x rate = amount: a pack size in the name ("6 Tabs", "100 NOS") does not agree
        if (
          m?.[1] &&
          m[2] &&
          m[3] &&
          nq > 0 &&
          nr > 0 &&
          na > 0 &&
          Math.abs(nq * nr - na) <= Math.max(1, na * 0.005)
        ) {
          description = m[1].trim();
          qtyRaw = `${m[2]} ${m[3]}`;
          qtyFromName = true;
          stats.qtyFromName += 1;
        } else if (/\s\d{1,4}$/.test(description)) stats.qtyEmptyNameEndsInNumber += 1;
        else if (/^\d{1,4}\b/.test(batchRaw)) {
          stats.qtyEmptyBatchStartsWithNumber += 1;
          // "<number> <batch>" in the batch cell, no unit word between: the number is the quantity
          // only when number x rate = amount (never without that check). Shown amber.
          const bm = /^(\d{1,4})\s+(\S.*)$/.exec(batchRaw);
          const bq = bm?.[1] ? Number(bm[1]) : 0;
          const rest = bm?.[2]?.trim() ?? '';
          const first = rest.split(/\s+/)[0] ?? '';
          const arithmeticOk =
            bq > 0 && nr > 0 && na > 0 && Math.abs(bq * nr - na) <= Math.max(1, na * 0.005);
          // The arithmetic is already a strong check. Beyond a batch-shaped token, a quantity above 1
          // (a 1 matches by accident too easily) also takes a plain token that is not a date and not a
          // unit word: whatever is not a batch is then dropped from the batch cell by cleanBatchCell.
          const dateLike = /[-/.]/.test(first) && normalizeExpiry(first) !== null;
          const plainToken =
            bq >= 2 &&
            /^[A-Za-z0-9][A-Za-z0-9/-]*$/.test(first) &&
            normalizeExpiry(first) === null &&
            !/^(?:PKTS?|PCS?|TABS?|BOX(?:ES)?|NOS|AMPS?|VIALS?|BTLS?)$/i.test(first);
          if (!bm) stats.qtyBatchNoSplit += 1;
          else if (!(nr > 0 && na > 0)) stats.qtyBatchNoRateAmount += 1;
          else if (!arithmeticOk) stats.qtyBatchNoArithmetic += 1;
          else if (dateLike || (!looksLikeBatch(first) && !plainToken)) {
            stats.qtyBatchNotBatchShaped += 1;
            const shape = /^[A-Za-z]$/.test(first)
              ? 'singleLetter'
              : /^\d{1,4}$/.test(first)
                ? 'digits1to4'
                : /^[A-Za-z]{2,}$/.test(first)
                  ? 'lettersOnly'
                  : normalizeExpiry(first) !== null
                    ? 'dateLike'
                    : 'other';
            stats.qtyBatchRestShapes[shape] = (stats.qtyBatchRestShapes[shape] ?? 0) + 1;
          }
          if (arithmeticOk && !dateLike && (looksLikeBatch(first) || plainToken)) {
            qtyRaw = String(bq);
            batchRaw = rest;
            qtyFromName = true;
            stats.qtyFromBatchCell += 1;
          }
        }
      }

      // Skip non-line noise rows
      if (!description && !batchRaw && !qtyRaw) {
        if (costRaw || amountRaw) stats.figuresOnly += 1;
        continue;
      }

      if (
        printed &&
        !parseQty(qtyRaw).qty &&
        !normalizeUgxCell(rateText) &&
        (/(?:\b(?:total|balance|discount|tax|cash|change|payment|amount|payable|round|subtotal|order value|vat)\b)/i.test(
          fullLine,
        ) ||
          (!amountRaw && !batchRaw && !expRaw) ||
          (details.size && /^\d{1,2}$/.test(amountRaw) && !batchRaw && !expRaw))
      )
        continue;

      const pack = normalizePack(packRaw);
      const batchClean = flags.cleanup ? cleanBatchCell(batchRaw) : null;
      const originalBatch = batchClean ? batchClean.value : normalizeBatchNo(batchRaw);
      const batchNo =
        printed && !batchClean?.struck && (detail || expRaw)
          ? printedBatch(batchRaw, originalBatch, !!grid && (!!packRaw || crossCodes))
          : originalBatch;
      const directExpiry = expRaw ? normalizeExpiry(expRaw) : null;
      const expiryDate = directExpiry || (printed ? printedExpiry(expRaw) : null);
      const qtyText = printed ? quantityText(qtyRaw) : qtyRaw;
      const qtyParsed = parseQty(qtyText);
      const freeQty = qtyParsed.free;
      let unitCostUgx = normalizeUgxCell(rateText) ?? 0;
      let amountParsed = amountRaw.length > 0 ? normalizeUgxCell(amountRaw) : null;
      // A page with no header row has no discount column: a discount printed between the rate and
      // the amount puts two money boxes in one cell. They are never joined into one figure: the
      // amount is the right-most box, and a rate cell with two boxes is left for the person to type.
      const moneyIn = (k: PhotoColumnKey): PositionedTextToken[] =>
        (buckets.get(k) ?? [])
          .filter((t) => MONEY_SHAPE.test(t.text.trim()))
          .sort((a, b) => a.x - b.x);
      const extraMoney =
        layout?.source === 'data' &&
        (moneyIn('unitCostUgx').length > 1 || moneyIn('lineTotalUgx').length > 1);
      let costIssue: MoneyReadIssue | null = null;
      if (extraMoney) {
        const amountBoxes = moneyIn('lineTotalUgx');
        const lastAmount = amountBoxes[amountBoxes.length - 1];
        if (amountBoxes.length > 1 && lastAmount) amountParsed = normalizeUgxCell(lastAmount.text);
        if (moneyIn('unitCostUgx').length > 1) {
          unitCostUgx = 0;
          costIssue = { raw: costRaw, parsedAs: 0 };
        }
      }
      let invoicedQty = qtyParsed.qty;
      const checked =
        printed && !extraMoney && (!amountParsed || invoicedQty * unitCostUgx !== amountParsed)
          ? checkedMoney(invoicedQty, rateText, amountRaw)
          : null;
      if (checked) {
        unitCostUgx = checked.rate;
        amountParsed = checked.amount;
      }
      // A tick across the quantity is often read as a digit. The repetition on the
      // batch row supplies a second reading, verified against both printed money cells.
      if (detail && amountParsed && unitCostUgx && invoicedQty * unitCostUgx !== amountParsed) {
        const q = detail.quantity;
        if (q && q * unitCostUgx === amountParsed) {
          invoicedQty = q;
          regrouped = true;
        }
      }
      // Recover a missing quantity only with an explicit quantity column and
      // two printed figures. Avoid free goods and invoices carrying a discount.
      if (
        printed &&
        !extraMoney &&
        unitCostUgx > 0 &&
        amountParsed &&
        amountParsed > 0 &&
        hasHeaderRow &&
        cols.some((c) => c.key === 'invoicedQty') &&
        !freeQty &&
        !/disc|tax|vat/i.test(rowText(rows[tableStart - 1] as TextRow)) &&
        /[a-z]{3}/i.test(description) &&
        (!qtyRaw ||
          ((buckets.get('invoicedQty')?.[0]?.height ?? 0) >
            2 * median(row.tokens.map((t) => t.height ?? 14)) &&
            qtyRaw.includes(String(amountParsed / unitCostUgx))) ||
          (!invoicedQty && /^[A-Za-z|]$/.test(qtyRaw)) ||
          (cols.some((c) => c.key === 'ignore') &&
            /^\d+$/.test(qtyRaw) &&
            invoicedQty > amountParsed / unitCostUgx &&
            editDistance(String(amountParsed / unitCostUgx), qtyRaw) === 1))
      ) {
        const q = amountParsed / unitCostUgx;
        if (q !== invoicedQty && Number.isInteger(q) && q >= 1 && q <= 999) {
          invoicedQty = q;
          regrouped = true;
        }
      }
      // Does the row agree as READ (before any repair)? Used for the page-fit checks below.
      const readFit =
        invoicedQty > 0 && unitCostUgx > 0 && amountParsed !== null && amountParsed > 0
          ? Math.abs(invoicedQty * unitCostUgx - amountParsed) <=
            Math.max(1, invoicedQty * unitCostUgx * 0.005)
          : null;
      let repairedField: 'invoicedQty' | 'unitCostUgx' | 'lineTotalUgx' | null = null;
      if (flags.cleanup && amountParsed !== null && !extraMoney) {
        const fix = repairRow(invoicedQty, unitCostUgx, amountParsed);
        if (fix) {
          repairedField = fix.field;
          if (fix.field === 'invoicedQty') invoicedQty = fix.value;
          else if (fix.field === 'unitCostUgx') unitCostUgx = fix.value;
          else amountParsed = fix.value;
        }
      }
      const lineTotalUgx = amountParsed ?? invoicedQty * unitCostUgx;

      // Row shapes (counts only): a name without figures, or figures without a name, point at rows
      // whose description and figures were read on different lines.
      {
        const named = description.replace(/[^A-Za-z]/g, '').length >= 3;
        const figured = invoicedQty > 0 || unitCostUgx > 0 || (amountParsed ?? 0) > 0;
        if (named && !figured) stats.descOnly += 1;
        else if (!named && figured) stats.figuresOnly += 1;
        else if (named && figured) stats.nameAndFigures += 1;
        if (qtyParsed.qty === 0 && (unitCostUgx > 0 || (amountParsed ?? 0) > 0)) {
          if (qtyRaw === '') stats.qtyCellEmpty += 1;
          else stats.qtyCellNoDigits += 1;
        }
      }

      if (invoicedQty === 0 && unitCostUgx === 0 && lineTotalUgx === 0) continue;
      // Without a header row the page may contain header text with numbers in it (a phone
      // number, a date): a table line has a quantity and a price.
      if (!hasHeaderRow) {
        if (invoicedQty === 0 || (unitCostUgx === 0 && !amountParsed)) {
          stats.rows += 1;
          stats.droppedNoFigures += 1;
          continue;
        }
        // With no header to confirm the columns (a saved layout, carried columns) a table line is
        // stricter: a name with letters in it and, for a SAVED layout (not columns carried from page 1 of the same
        // invoice), figures that agree with each other. Junk read
        // through a layout that does not fit the page (sideways, wrong supplier) fails this.
        const letters = description.replace(/[^A-Za-z]/g, '').length;
        // A saved layout is checked hardest (it may not fit the page at all); columns carried from
        // page 1 of the same invoice only need a name.
        if (layout?.source === 'template' ? letters < 3 : description.trim().length < 2) {
          stats.rows += 1;
          stats.droppedNoName += 1;
          continue;
        }
      }
      // For a saved layout: does qty x rate = amount on this row? (used page-wide below, not per row)
      rateless.push(
        !hasHeaderRow &&
          unitCostUgx === 0 &&
          (layout?.columns.some((c) => c.key === 'unitCostUgx') ?? false),
      );
      fit.push(readFit);
      stats.rows += 1;
      if (unitCostUgx > 0) stats.withRate += 1;
      if (readFit === true) stats.agreeing += 1;
      let arithmetic: DraftInvoiceLine['arithmetic'];
      if (flags.rowCheck) {
        if (invoicedQty > 0 && unitCostUgx > 0 && amountParsed !== null && amountParsed > 0) {
          const expected = invoicedQty * unitCostUgx;
          arithmetic =
            Math.abs(expected - amountParsed) <= Math.max(1, expected * 0.005) ? 'ok' : 'mismatch';
        } else {
          arithmetic = 'unchecked';
        }
      }

      const lineIndex = lines.length;
      lines.push({
        lineIndex,
        description,
        packText: packRaw || `${String(pack.baseQty)}'s`,
        packBaseQty: pack.baseQty,
        batchNo,
        expiryDate,
        invoicedQty,
        receivedQty: invoicedQty,
        freeQty,
        unitCostUgx,
        lineTotalUgx,
        ...(arithmetic ? { arithmetic } : {}),
        ...(batchClean?.struck ? { batchStruck: true } : {}),
        ...(costIssue ? { costIssue } : {}),
        verified: false,
      });

      const fields: Array<[CellFieldName, string, boolean, PhotoColumnKey]> = [
        ['description', description, description.length > 0, 'description'],
        ['pack', packRaw, packRaw.length > 0, 'pack'],
        ['batchNo', batchRaw, batchNo.length > 0, 'batchNo'],
        ['expiryDate', expRaw, expiryDate !== null, 'expiryDate'],
        ['invoicedQty', qtyRaw, invoicedQty > 0, 'invoicedQty'],
        ['unitCostUgx', costRaw, unitCostUgx > 0, 'unitCostUgx'],
        ['lineTotalUgx', amountRaw, lineTotalUgx > 0, 'lineTotalUgx'],
      ];
      for (const [field, rawText, ok, colKey] of fields) {
        let confidence = confOf(colKey, ok);
        if (
          (printed && amountParsed === null && field === 'lineTotalUgx') ||
          (nameChanged && field === 'description') ||
          regrouped ||
          (detail && (field === 'batchNo' || field === 'expiryDate')) ||
          (batchNo !== originalBatch && field === 'batchNo') ||
          (expiryDate !== directExpiry && field === 'expiryDate') ||
          recoveredColumns ||
          (field === 'invoicedQty' && qtyText !== qtyRaw) ||
          (field === 'unitCostUgx' && rateText !== costRaw) ||
          (checked && (field === 'unitCostUgx' || field === 'lineTotalUgx'))
        )
          confidence = Math.min(confidence, 0.6);
        if (field === 'batchNo' && batchClean?.struck) confidence = Math.min(confidence, 0.5);
        // An expiry that was only readable after repairing an OCR slip is a guess: amber (FEFO and
        // the expired-stock block depend on it).
        if (
          field === 'expiryDate' &&
          flags.cleanup &&
          expiryDate !== null &&
          expiryNeededRepair(expRaw)
        ) {
          confidence = Math.min(confidence, 0.6);
        }
        if (field === 'batchNo' && batchClean?.repaired) confidence = Math.min(confidence, 0.6);
        if (field === 'batchNo' && batchFromQtyCell) confidence = Math.min(confidence, 0.6);
        if (extraMoney && (field === 'unitCostUgx' || field === 'lineTotalUgx'))
          confidence = Math.min(confidence, 0.5);
        if (field === 'invoicedQty' && qtyFromName) confidence = Math.min(confidence, 0.6);
        // a row the drift alignment put together (not by height) is a guess: amber
        if (row.moved) confidence = Math.min(confidence, 0.6);
        // A field rebuilt from the other two (qty x rate = amount) is a guess: amber.
        if (repairedField === field) confidence = Math.min(confidence, 0.6);
        if (
          arithmetic === 'mismatch' &&
          (field === 'invoicedQty' || field === 'unitCostUgx' || field === 'lineTotalUgx')
        ) {
          confidence = Math.min(confidence, 0.5);
        }
        confidences.push({ lineIndex, field, confidence, rawText });
      }
    }
  }

  if (rateless.some(Boolean) && !fit.some((f) => f === true)) {
    // A row with no rate is kept (amber) only on a page where at least one row agrees (qty x rate =
    // amount): there a faint rate cell is the likely reason. With no agreeing row the page is notes or
    // totals ("Payment terms | 30 days | 1,250,000") and such rows are dropped.
    const keep = rateless.map((r) => !r);
    const kept: DraftInvoiceLine[] = [];
    const keptConf: CellConfidence[] = [];
    const keptFit: Array<boolean | null> = [];
    lines.forEach((l, i) => {
      if (!keep[i]) return;
      const ni = kept.length;
      kept.push({ ...l, lineIndex: ni });
      keptFit.push(fit[i] ?? null);
      for (const c of confidences) if (c.lineIndex === i) keptConf.push({ ...c, lineIndex: ni });
    });
    lines.length = 0;
    lines.push(...kept);
    confidences.length = 0;
    confidences.push(...keptConf);
    fit.length = 0;
    fit.push(...keptFit);
  }
  if (layout?.source === 'template' || layout?.source === 'carry') {
    // Does the saved (or carried) layout fit this page? Of the rows that have qty, rate and amount, at least
    // 60 % must agree (qty x rate = amount). A genuinely misread row then stays, amber, instead of
    // vanishing; a layout that fits nothing (sideways page, other supplier) yields no lines.
    const full = fit.filter((f): f is boolean => f !== null);
    const agreeing = full.filter(Boolean).length;
    // With 3+ full rows 60 % must agree; with fewer, one agreeing row is enough (one misread of two
    // rows must not empty the page).
    const fits = full.length < 3 ? agreeing >= 1 : agreeing / full.length >= 0.6;
    if (full.length > 0 && !fits) {
      // Only a saved layout is reported as "did not fit": a carried page that fits nothing is simply
      // a page with no table (totals, notes).
      templateRejected = layout.source === 'template';
      stats.fitRejected = true;
      return {
        supplierName,
        footerSupplier: footerSupplier(rows),
        invoiceNo,
        invoiceDate,
        declaredTotal,
        lines: [],
        confidences: [],
        layout,
        templateRejected,
        stats,
      };
    }
    if (lines.length === 0 && layout.source === 'template') templateRejected = true;
  }
  return {
    supplierName,
    footerSupplier: footerSupplier(rows),
    invoiceNo,
    invoiceDate,
    declaredTotal,
    lines,
    confidences,
    layout,
    templateRejected,
    stats: { ...stats, lines: lines.length },
  };
}

/**
 * Reconstructs a structured DraftInvoice + per-cell confidences from positioned text tokens
 * (shared between T0 digital PDF text layers and T1 PaddleOCR bounding boxes per PLAN §5.2).
 */
export function reconstructInvoiceFromPositionedTokens(
  tokens: readonly PositionedTextToken[],
  sourceTier: 'T0_PDF' | 'T1_OCR',
  options: ReconstructOptions = {},
): ReconstructResult {
  return reconstructInvoiceFromPages([{ tokens, width: options.pageWidth }], sourceTier, options);
}

/**
 * Reconstructs ONE invoice from the tokens of its pages, in order. With `flags.layoutMemory` the
 * columns found on a page that has a header are carried to the next pages (which usually repeat
 * no header), and a supplier's saved layout fills in when no header is readable.
 */
export function reconstructInvoiceFromPages(
  pages: ReadonlyArray<{
    tokens: readonly PositionedTextToken[];
    width?: number | undefined;
    /** `width` is the reach of the tokens, not the size of the photo. */
    widthEstimated?: boolean | undefined;
    layoutRows?: DraftInvoiceLine[] | undefined;
  }>,
  sourceTier: 'T0_PDF' | 'T1_OCR',
  options: ReconstructOptions = {},
): ReconstructResult {
  const flags: ReconstructFlags = { ...NO_RECONSTRUCT_FLAGS, ...options.flags };
  let supplierName = '';
  let footerName = '';
  let invoiceNo = '';
  let invoiceDate: string | null = null;
  let declaredTotal: PageParse['declaredTotal'] = null;
  const lines: DraftInvoiceLine[] = [];
  const confidences: CellConfidence[] = [];
  let firstLayout: PhotoColumnLayout | null = null;
  let carry: PhotoColumnLayout | null = null;
  const sources: ReconstructResult['pageLayoutSources'] = [];
  const pageStats: PageStats[] = [];
  let anyRejected = false;

  for (const page of pages) {
    const pageWidth =
      page.width ?? options.pageWidth ?? Math.max(1, ...page.tokens.map((t) => tokenRight(t)));
    const parsed = parsePage(
      page.tokens,
      sourceTier,
      pageWidth,
      options,
      carry,
      page.widthEstimated === true,
    );
    // Manual corrections win. Never discard free units, pack conversions or a more complete page.
    const candidate = page.layoutRows;
    if (
      sourceTier === 'T1_OCR' &&
      !options.columnOverride &&
      !options.template &&
      candidate?.length &&
      // A split row can leave a nameless batch/price fragment. Ignore it only
      // when the new read has already recovered its batch and amount.
      candidate.length >=
        parsed.lines.filter(
          (line) =>
            line.description.trim() ||
            !line.batchNo ||
            !candidate.some(
              (r) => r.batchNo === line.batchNo && r.lineTotalUgx === line.lineTotalUgx,
            ),
        ).length &&
      !parsed.lines.some((l) => l.freeQty || l.freeQtyIssue || l.packBaseQty > 1 || l.qtyIssue)
    ) {
      parsed.lines = candidate;
      parsed.stats.lines = candidate.length;
      parsed.confidences = [];
      for (const line of candidate) {
        const fields: Array<[CellFieldName, string]> = [
          ['description', line.description],
          ['pack', ''],
          ['invoicedQty', String(line.invoicedQty)],
          ['freeQty', ''],
          ['batchNo', line.batchNo],
          ['expiryDate', line.expiryDate ?? ''],
          ['unitCostUgx', String(line.unitCostUgx)],
          ['lineTotalUgx', String(line.lineTotalUgx)],
        ];
        for (const [field, rawText] of fields)
          parsed.confidences.push({ lineIndex: line.lineIndex, field, rawText, confidence: 0.5 });
      }
    }
    sources.push(parsed.layout?.source ?? null);
    pageStats.push(parsed.stats);
    if (parsed.templateRejected) anyRejected = true;
    if (!firstLayout && parsed.layout) firstLayout = parsed.layout;
    if (
      parsed.layout &&
      (parsed.layout.source === 'header' || parsed.layout.source === 'override')
    ) {
      carry = parsed.layout;
    }
    supplierName ||= parsed.supplierName;
    footerName ||= parsed.footerSupplier;
    invoiceNo ||= parsed.invoiceNo;
    invoiceDate ??= parsed.invoiceDate;
    if (parsed.declaredTotal) {
      if (!declaredTotal || parsed.declaredTotal.final || !declaredTotal.final) {
        declaredTotal = parsed.declaredTotal;
      }
    }
    const base = lines.length;
    for (const l of parsed.lines) lines.push({ ...l, lineIndex: l.lineIndex + base });
    for (const c of parsed.confidences) confidences.push({ ...c, lineIndex: c.lineIndex + base });
  }
  void flags;
  // No page shows the supplier at the top (a continuation page read on its own): the
  // "For <company> Ltd" line above the signature names it.
  supplierName ||= footerName;

  // Row numbers ("Sl No") that ended up at the front of the names: judged over the whole invoice.
  // The cleaned name is shown amber (confirm it) and the original wording stays in rawText.
  stripRowSerialsDetailed(lines.map((l) => l.description)).forEach((r, i) => {
    const l = lines[i];
    if (!l || !r.stripped) return;
    lines[i] = { ...l, description: r.text };
    const ci = confidences.findIndex(
      (c) => c.lineIndex === l.lineIndex && c.field === 'description',
    );
    const c = confidences[ci];
    if (c) confidences[ci] = { ...c, confidence: Math.min(c.confidence, 0.6) };
  });

  const subtotalUgx = lines.reduce((sum, l) => sum + l.lineTotalUgx, 0);
  return {
    sourceTier,
    supplierName,
    invoiceNo,
    invoiceDate,
    subtotalUgx,
    discountUgx: 0,
    taxUgx: 0,
    totalUgx: declaredTotal?.value ?? subtotalUgx,
    lines,
    confidences,
    layout: firstLayout,
    pageLayoutSources: sources,
    pageStats,
    // The hint is for an invoice the saved layout gave nothing for; a totals-only last page among
    // pages that read fine must not replace "extracted N lines".
    templateRejected: anyRejected && lines.length === 0,
  };
}
