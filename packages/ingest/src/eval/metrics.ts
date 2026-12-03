import { batchNoKey, normalizeExpiryYearMonth, normalizeInvoiceDate } from '../normalizers.js';
import { alignLines, descriptionSimilarity, editDistance, type AlignableLine } from './align.js';
import type { TruthInvoice, TruthLine } from './truth.js';

export interface Counter {
  n: number;
  ok: number;
}

export const rate = (c: Counter): number | null => (c.n === 0 ? null : c.ok / c.n);
const add = (c: Counter, ok: boolean): void => {
  c.n++;
  if (ok) c.ok++;
};
const newCounter = (): Counter => ({ n: 0, ok: 0 });
const mergeCounter = (a: Counter, b: Counter): void => {
  a.n += b.n;
  a.ok += b.ok;
};

/** What the reader produced for one line. */
export interface PredLine {
  description: string;
  packText?: string;
  batchNo: string;
  expiryDate: string | null;
  invoicedQty: number;
  freeQty: number;
  unitCostUgx: number;
  lineTotalUgx: number;
  arithmetic?: 'ok' | 'mismatch' | 'unchecked';
  batchStruck?: boolean;
}

export interface PredInvoice {
  supplierName: string;
  invoiceNo: string;
  invoiceDate: string | null;
  totalUgx: number;
  lines: PredLine[];
  /** Per page counts from the reader (numbers only), for the debugging view. */
  pageStats?: Array<{
    source: string | null;
    rows: number;
    droppedNoFigures: number;
    droppedNoName: number;
    withRate: number;
    agreeing: number;
    snap?: string | null;
    descOnly?: number;
    figuresOnly?: number;
    nameAndFigures?: number;
    qtyCellEmpty?: number;
    qtyCellNoDigits?: number;
    slope?: string;
    pairedByOrder?: boolean;
    qtyFromName?: number;
    qtyEmptyNameEndsInNumber?: number;
    qtyEmptyBatchStartsWithNumber?: number;
    qtyFromBatchCell?: number;
    qtyBatchNoSplit?: number;
    qtyBatchNoRateAmount?: number;
    qtyBatchNoArithmetic?: number;
    qtyBatchNotBatchShaped?: number;
    qtyBatchRestShapes?: Record<string, number>;
    orderRefused?: string;
    fragmentsMerged?: number;
    rowsMoved?: number;
    header?: {
      status: string;
      bestKeys: number;
      twoLineCandidate: boolean;
      missing: string[];
      extraWords?: string[];
    };
    fitRejected: boolean;
    lines: number;
  }>;
}

/** Ordered ids the description matches (catalogue ids, then reference ids). */
export type DescriptionMatcher = (description: string) => string[];

export const FIELD_NAMES = [
  'description',
  'qty',
  'freeQty',
  'unitPrice',
  'amount',
  'batch',
  'expiry',
] as const;
export type FieldName = (typeof FIELD_NAMES)[number];

/** Raw counts for one invoice; summed into group and overall metrics. */
export interface InvoiceCounts {
  header: { supplier: Counter; invoiceNo: Counter; date: Counter; grandTotal: Counter };
  lines: {
    truth: number;
    predicted: number;
    matched: number;
    /** Truth lines paired to a predicted line by order only (not counted as found). */
    orderPaired: number;
    /** Lines on invoices and pages the truth covers: the denominator and numerator of precision. */
    precisionPredicted: number;
    precisionMatched: number;
    exact: Counter;
  };
  /** Per field, over matched lines the truth states (and is sure of). */
  fieldsOnMatched: Record<FieldName, Counter>;
  /** Per field, over ALL truth lines the truth states: a missed line counts as wrong. */
  fieldsOnTruth: Record<FieldName, Counter>;
  /** A batch (or expiry) read where the truth has none, over matched lines with none. */
  invented: { batch: Counter; expiry: Counter };
  arithmetic: {
    predConsistent: Counter;
    truthConsistent: Counter;
    sumMatchesTotal: Counter;
    /** Among lines flagged `mismatch`, how many really have a wrong qty/rate/amount. */
    flagPrecision: Counter;
    /** Among lines with a wrong qty/rate/amount, how many were flagged. */
    flagRecall: Counter;
  };
  struckBatch: { flagged: number; flaggedWrong: number };
  matching: {
    /** Truth line carries `product_id`: is it the top-1 / in the top-3 for the PREDICTED description? */
    top1: Counter;
    top3: Counter;
    /** No product_id: does the predicted description give the same top-1 as the TRUTH description? */
    agreeTop1: Counter;
    /** ... is the truth description's top-1 in the predicted description's top-3? */
    agreeIn3: Counter;
    /** Reference baseline: the truth description's own top-1 / top-3 (only with product_id). */
    truthTop1: Counter;
    truthTop3: Counter;
  };
  failures: Record<string, number>;
  /** Debugging counts (numbers only): reader page stats and the positional check. */
  diag: Record<string, number>;
}

export function emptyCounts(): InvoiceCounts {
  const fields = (): Record<FieldName, Counter> =>
    Object.fromEntries(FIELD_NAMES.map((f) => [f, newCounter()])) as Record<FieldName, Counter>;
  return {
    header: {
      supplier: newCounter(),
      invoiceNo: newCounter(),
      date: newCounter(),
      grandTotal: newCounter(),
    },
    lines: {
      truth: 0,
      predicted: 0,
      matched: 0,
      precisionPredicted: 0,
      precisionMatched: 0,
      orderPaired: 0,
      exact: newCounter(),
    },
    fieldsOnMatched: fields(),
    fieldsOnTruth: fields(),
    invented: { batch: newCounter(), expiry: newCounter() },
    arithmetic: {
      predConsistent: newCounter(),
      truthConsistent: newCounter(),
      sumMatchesTotal: newCounter(),
      flagPrecision: newCounter(),
      flagRecall: newCounter(),
    },
    struckBatch: { flagged: 0, flaggedWrong: 0 },
    matching: {
      top1: newCounter(),
      top3: newCounter(),
      agreeTop1: newCounter(),
      agreeIn3: newCounter(),
      truthTop1: newCounter(),
      truthTop3: newCounter(),
    },
    failures: {},
    diag: {},
  };
}

export function mergeCounts(into: InvoiceCounts, from: InvoiceCounts): void {
  for (const k of ['supplier', 'invoiceNo', 'date', 'grandTotal'] as const) {
    mergeCounter(into.header[k], from.header[k]);
  }
  into.lines.truth += from.lines.truth;
  into.lines.predicted += from.lines.predicted;
  into.lines.matched += from.lines.matched;
  into.lines.orderPaired += from.lines.orderPaired;
  into.lines.precisionPredicted += from.lines.precisionPredicted;
  into.lines.precisionMatched += from.lines.precisionMatched;
  mergeCounter(into.lines.exact, from.lines.exact);
  for (const f of FIELD_NAMES) {
    mergeCounter(into.fieldsOnMatched[f], from.fieldsOnMatched[f]);
    mergeCounter(into.fieldsOnTruth[f], from.fieldsOnTruth[f]);
  }
  mergeCounter(into.invented.batch, from.invented.batch);
  mergeCounter(into.invented.expiry, from.invented.expiry);
  for (const k of Object.keys(into.arithmetic) as Array<keyof InvoiceCounts['arithmetic']>) {
    mergeCounter(into.arithmetic[k], from.arithmetic[k]);
  }
  into.struckBatch.flagged += from.struckBatch.flagged;
  into.struckBatch.flaggedWrong += from.struckBatch.flaggedWrong;
  for (const k of Object.keys(into.matching) as Array<keyof InvoiceCounts['matching']>) {
    mergeCounter(into.matching[k], from.matching[k]);
  }
  for (const [k, v] of Object.entries(from.failures))
    into.failures[k] = (into.failures[k] ?? 0) + v;
  for (const [k, v] of Object.entries(from.diag)) into.diag[k] = (into.diag[k] ?? 0) + v;
}

// ------------------------------------------------------------------------------------------

const num = (v: number | null | undefined): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
const numEq = (a: number | null, b: number | null): boolean =>
  a !== null && b !== null && Math.abs(a - b) <= 0.5;
const alnum = (s: string | null | undefined): string =>
  (s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const TRUTH_KEY: Record<string, string[]> = {
  unitPrice: ['unitPrice', 'unit_price', 'rate'],
  freeQty: ['freeQty', 'free_qty'],
  batch: ['batch', 'batch_no'],
  expiry: ['expiry', 'expiry_raw'],
};
/** The truth lists the fields its author is unsure of (by the truth's own names): those are not scored. */
const isUncertain = (t: TruthLine, f: string): boolean =>
  (TRUTH_KEY[f] ?? [f]).some((k) => t.uncertain?.includes(k));

/** Error shape of a wrong number, without the numbers themselves (safe to share). */
export function classifyNumberError(pred: number, truth: number): string {
  const p = String(Math.round(pred));
  const t = String(Math.round(truth));
  if (pred === 0) return 'read_as_zero_or_missing';
  if (p.length === t.length) {
    const d = [...p].filter((c, i) => c !== t[i]).length;
    return d === 1 ? 'one_digit_substituted' : 'several_digits_wrong';
  }
  if (p.length === t.length - 1 && editDistance(p, t) === 1) return 'digit_dropped';
  if (p.length === t.length + 1 && editDistance(p, t) === 1) return 'digit_added';
  if (Math.abs(pred * 10 - truth) < 1 || Math.abs(pred / 10 - truth) < 1) return 'factor_of_ten';
  return 'other';
}

export function classifyTextError(pred: string, truth: string): string {
  if (!pred) return 'read_as_empty';
  const d = editDistance(pred, truth);
  if (d === 1) return 'one_character';
  if (d === 2) return 'two_characters';
  if (pred.length > truth.length + 2) return 'extra_characters';
  return 'different';
}

/** Integers written in a pack text ("10x10 tabs" -> [10, 10]). */
function packNumbers(pack: string | null | undefined): number[] {
  return (pack ?? '').match(/\d+/g)?.map(Number) ?? [];
}

/**
 * Why a field is wrong, from how the wrong value relates to the truth (no values in the result): it
 * is another field of the same row (`took_rate`), the same field of a neighbouring row
 * (`from_neighbour_row`: the row above or below, up to two rows away), part of the pack text, and so on.
 * First match wins.
 */
function causeOf(
  field: FieldName,
  t: TruthLine,
  neighbours: readonly TruthLine[],
  read: {
    qty?: number;
    free?: number;
    rate?: number;
    amount?: number;
    batch?: string;
    ym?: string | null;
  },
): string {
  const tq = num(t.qty);
  const tu = num(t.unit_price);
  const ta = num(t.amount);
  const tf = num(t.free_qty);
  const isNum = field === 'qty' || field === 'unitPrice' || field === 'amount';
  if (isNum) {
    const v = field === 'qty' ? read.qty : field === 'unitPrice' ? read.rate : read.amount;
    if (v === undefined || v === 0) return 'read_as_zero_or_missing';
    const own = field === 'qty' ? tq : field === 'unitPrice' ? tu : ta;
    const mine = (l: TruthLine): number | null =>
      field === 'qty' ? num(l.qty) : field === 'unitPrice' ? num(l.unit_price) : num(l.amount);
    if (field === 'qty') {
      if (tf !== null && tf > 0 && (v === tf || (tq !== null && v === tq + tf)))
        return 'took_free_qty';
      if (packNumbers(t.pack).includes(v)) return 'took_pack_size';
      if (tu !== null && v === tu) return 'took_rate';
      if (ta !== null && v === ta) return 'took_amount';
    } else if (field === 'unitPrice') {
      if (ta !== null && v === ta) return 'took_amount';
      if (tq !== null && v === tq) return 'took_qty';
    } else {
      if (tu !== null && v === tu) return 'took_rate';
      if (tq !== null && v === tq) return 'took_qty';
    }
    if (neighbours.some((l) => mine(l) === v && v !== own)) return 'from_neighbour_row';
    return own === null ? 'other' : classifyNumberError(v, own);
  }
  if (field === 'batch') {
    const pk = batchNoKey(read.batch);
    const tk = batchNoKey(t.batch?.trim() ?? '');
    if (!pk) return 'read_as_empty';
    if (neighbours.some((l) => batchNoKey(l.batch?.trim() ?? '') === pk && pk !== tk))
      return 'from_neighbour_row';
    if (/^PKTS?[A-Z0-9]/.test(pk) && !/^PKT/.test(tk)) return 'unit_prefix';
    if (tk.startsWith(pk) && pk.length < tk.length) return 'truncated';
    if (pk.includes(tk) && pk.length > tk.length) {
      // what the extra characters are: a qty or unit in front, a date behind, or something else
      if (pk.endsWith(tk)) {
        const pre = pk.slice(0, pk.length - tk.length);
        if (/^\d+$/.test(pre)) return 'extra_leadingDigits';
        if (/^(?:PKTS?|PCS?|TABS?|BOX|BOXES|NOS|AMPS?|VIALS?|BTLS?)\d*$/.test(pre))
          return 'extra_leadingUnitWord';
        // what the leading extra looks like: one letter, one or two characters, a word, or a mix
        if (/^[A-Z]$/.test(pre)) return 'extra_leadingOther_singleLetter';
        if (pre.length <= 2) return 'extra_leadingOther_oneTwoChars';
        if (/^[A-Z]{3,}$/.test(pre)) return 'extra_leadingOther_word';
        return 'extra_leadingOther_mixed';
      }
      if (pk.startsWith(tk)) {
        const post = pk.slice(tk.length);
        if (/^\d{1,2}[-/]?\d{2,4}$/.test(post) || /^[A-Z]{3}\d{2,4}$/.test(post))
          return 'extra_trailingDate';
        return 'extra_trailingOther';
      }
      return 'extra_middle';
    }
    return classifyTextError(pk, tk);
  }
  if (field === 'expiry') {
    const ym = read.ym ?? null;
    const te = t.expiry?.trim() ?? '';
    if (!ym) return 'read_as_empty';
    if (neighbours.some((l) => (l.expiry?.trim() ?? '') === ym && ym !== te))
      return 'from_neighbour_row';
    const [py, pm] = ym.split('-').map(Number);
    const [ty, tm] = te.split('-').map(Number);
    if (py === undefined || pm === undefined || ty === undefined || tm === undefined)
      return 'other';
    if (py === ty) return 'month_wrong_year_ok';
    if (pm === tm) return Math.abs(py - ty) === 1 ? 'year_off_by_one' : 'year_wrong_month_ok';
    return 'month_and_year_wrong';
  }
  return 'other';
}

const toAlignable = (
  description: string,
  qty: number | null,
  unitPrice: number | null,
  amount: number | null,
  batch?: string | null,
  expiry?: string | null,
): AlignableLine => ({ description, qty, unitPrice, amount, batch, expiry });

export function evaluateInvoice(
  truth: TruthInvoice,
  predAll: PredInvoice,
  matcher?: DescriptionMatcher,
): InvoiceCounts {
  const c = emptyCounts();
  const bump = (key: string, n = 1): void => {
    if (n > 0) c.diag[key] = (c.diag[key] ?? 0) + n;
  };
  // Which lines the truth covers. A line read where the truth has none cannot be called wrong:
  // precision (and the junk-line kinds) count only lines on invoices or pages the truth transcribes.
  const status = truth.line_items_status ?? '';
  const untranscribed = truth.line_items.length === 0 || /^\s*not\s+transcribed/i.test(status);
  const partly = !untranscribed && /^\s*partly\s+transcribed/i.test(status);
  let pred: PredInvoice = predAll;
  let countPrecision = true;
  if (untranscribed) {
    bump('diag.excluded.untranscribed.invoices');
    bump('diag.excluded.untranscribed.linesRead', predAll.lines.length);
    // keep every read line for scoring: with an empty truth list nothing can be missed, and a file
    // that says "not transcribed" but lists some rows still gets its recall and fields scored
    countPrecision = false;
  } else if (partly) {
    const truthPages = new Set(
      truth.line_items.map((l) => l.page).filter((p): p is number => typeof p === 'number'),
    );
    const stats = predAll.pageStats;
    if (
      truthPages.size > 0 &&
      stats &&
      stats.length === truth.images.length &&
      stats.reduce((n, ps) => n + ps.lines, 0) === predAll.lines.length
    ) {
      // Predicted lines come page by page: keep those on pages that have truth rows.
      const keep: PredLine[] = [];
      let at = 0;
      stats.forEach((ps, k) => {
        const page = truth.images[k]?.page ?? k + 1;
        const slice = predAll.lines.slice(at, at + ps.lines);
        at += ps.lines;
        if (truthPages.has(page)) keep.push(...slice);
        else {
          bump('diag.excluded.partly.pagesLeftOut');
          bump('diag.excluded.partly.linesRead', slice.length);
        }
      });
      pred = { ...predAll, lines: keep };
      bump('diag.excluded.partly.invoices');
    } else {
      // No page information to tell which lines the truth covers: recall is scored, precision is not.
      countPrecision = false;
      bump('diag.excluded.partlyNoPageInfo.invoices');
      bump('diag.excluded.partlyNoPageInfo.linesRead', predAll.lines.length);
    }
  }
  const fail = (key: string): void => {
    c.failures[key] = (c.failures[key] ?? 0) + 1;
  };

  // Header ----------------------------------------------------------------------------------
  const truthTokens = truth.supplier
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((t) => t.length >= 3);
  if (truthTokens.length > 0) {
    const predUp = pred.supplierName.toUpperCase();
    const hit = truthTokens.filter((t) => predUp.includes(t)).length;
    add(c.header.supplier, hit / truthTokens.length >= 0.5);
  }
  if (truth.invoice_number) {
    const ok = alnum(pred.invoiceNo) === alnum(truth.invoice_number);
    add(c.header.invoiceNo, ok);
    if (!ok) fail(`header.invoiceNo:${pred.invoiceNo ? 'wrong' : 'not_found'}`);
  }
  if (truth.invoice_date) {
    const t = normalizeInvoiceDate(truth.invoice_date) ?? truth.invoice_date;
    const ok = pred.invoiceDate === t;
    add(c.header.date, ok);
    if (!ok) fail(`header.date:${pred.invoiceDate ? 'wrong' : 'not_found'}`);
  }
  const grand = num(truth.totals?.grand_total);
  if (grand !== null) {
    const ok = numEq(pred.totalUgx, grand);
    add(c.header.grandTotal, ok);
    if (!ok)
      fail(
        `header.grandTotal:${pred.totalUgx ? classifyNumberError(pred.totalUgx, grand) : 'not_found'}`,
      );
  }

  // Page diagnostics: counts per layout source, in the failure counters (numbers only).
  pred.pageStats?.forEach((ps, pi) => {
    const k = `diag.${ps.source ?? 'none'}${pi > 0 ? '' : '.first'}`;
    const inc = (name: string, n: number): void => {
      if (n > 0) c.diag[`${k}.${name}`] = (c.diag[`${k}.${name}`] ?? 0) + n;
    };
    inc('pages', 1);
    inc('rows', ps.rows);
    inc('droppedNoFigures', ps.droppedNoFigures);
    inc('droppedNoName', ps.droppedNoName);
    inc('withRate', ps.withRate);
    inc('agreeing', ps.agreeing);
    inc('fitRejected', ps.fitRejected ? 1 : 0);
    if (ps.snap) inc(`snap.${ps.snap}`, 1);
    inc('emptyPages', ps.lines === 0 ? 1 : 0);
    // all pages together, whatever the source: the shape of the rows read
    bump('diag.rows.descOnly', ps.descOnly ?? 0);
    bump('diag.rows.figuresOnly', ps.figuresOnly ?? 0);
    bump('diag.rows.nameAndFigures', ps.nameAndFigures ?? 0);
    bump('diag.rows.qtyCellEmpty', ps.qtyCellEmpty ?? 0);
    bump('diag.rows.qtyCellNoDigits', ps.qtyCellNoDigits ?? 0);
    if (ps.slope) bump(`diag.slope.${ps.slope}`);
    if (ps.pairedByOrder) bump('diag.rows.dpAligned');
    bump('diag.rows.dpMoved', ps.rowsMoved ?? 0);
    bump('diag.rows.qtyFromName', ps.qtyFromName ?? 0);
    bump('diag.rows.qtyFromBatchCell', ps.qtyFromBatchCell ?? 0);
    bump('diag.rows.qtyBatchCellRefused.noSplit', ps.qtyBatchNoSplit ?? 0);
    bump('diag.rows.qtyBatchCellRefused.noRateAmount', ps.qtyBatchNoRateAmount ?? 0);
    bump('diag.rows.qtyBatchCellRefused.noArithmetic', ps.qtyBatchNoArithmetic ?? 0);
    bump('diag.rows.qtyBatchCellRefused.notBatchShaped', ps.qtyBatchNotBatchShaped ?? 0);
    for (const [shape, n] of Object.entries(ps.qtyBatchRestShapes ?? {}))
      bump(`diag.rows.qtyBatchCellRest.${shape}`, n);
    bump('diag.rows.fragmentsMerged', ps.fragmentsMerged ?? 0);
    if (ps.header) {
      bump(`diag.header.status.${ps.header.status}`);
      if (ps.header.status === 'none')
        bump(`diag.header.none.bestKeys${Math.min(ps.header.bestKeys, 2)}`);
      if (ps.header.twoLineCandidate) bump('diag.header.twoLineCandidate');
      for (const k of ps.header.missing) bump(`diag.header.missing.${k}`);
      for (const g of ps.header.extraWords ?? []) bump(`diag.header.extraWord.${g}`);
    }
    if (ps.orderRefused) bump(`diag.rows.orderRefused.${ps.orderRefused}`);
    bump('diag.rows.qtyEmptyNameEndsInNumber', ps.qtyEmptyNameEndsInNumber ?? 0);
    bump('diag.rows.qtyEmptyBatchStartsWithNumber', ps.qtyEmptyBatchStartsWithNumber ?? 0);
  });

  // Lines -----------------------------------------------------------------------------------
  const tl = truth.line_items;
  c.lines.truth = tl.length;
  c.lines.predicted = predAll.lines.length; // lines read; precision uses precisionPredicted
  const alignment = alignLines(
    pred.lines.map((l) =>
      toAlignable(
        l.description,
        l.invoicedQty,
        l.unitCostUgx,
        l.lineTotalUgx,
        batchNoKey(l.batchNo) || null,
        l.expiryDate ? l.expiryDate.slice(0, 7) : null,
      ),
    ),
    tl.map((l) =>
      toAlignable(
        l.description,
        num(l.qty),
        num(l.unit_price),
        num(l.amount),
        batchNoKey(l.batch?.trim() ?? '') || null,
        normalizeExpiryYearMonth(l.expiry ?? '') ?? null,
      ),
    ),
  );
  c.lines.matched = alignment.truthToPred.filter((i) => i >= 0).length;
  if (c.lines.matched < tl.length) c.failures['line.missed'] = tl.length - c.lines.matched;
  if (countPrecision) {
    c.lines.precisionPredicted = pred.lines.length;
    c.lines.precisionMatched = c.lines.matched;
  }
  const extra = countPrecision ? pred.lines.length - c.lines.matched : 0;
  if (extra > 0) c.failures['line.extra'] = extra;

  // Predicted lines that match no truth line, by kind (numbers only): where the junk rows come from.
  const FOOTER_WORDS =
    /\b(?:(?:sub|grand|net)?\s?total|vat|tax|invoice|page|bank|account|a\/c|signature|received|terms|payment|discount|amount\s+in\s+words|rupees|shillings|only|thank|goods\s+once|subject\s+to)\b|\be\.?\s?&?\s?o\.?e/i;
  const pairedPreds = new Set<number>();
  alignment.truthToPred.forEach((pi) => pi >= 0 && pairedPreds.add(pi));
  alignment.truthToPredByOrder.forEach((pi) => pi >= 0 && pairedPreds.add(pi));
  const tally = (kind: string): void => {
    c.diag[`diag.unmatchedPred.${kind}`] = (c.diag[`diag.unmatchedPred.${kind}`] ?? 0) + 1;
  };
  pred.lines.forEach((l, pi) => {
    if (!countPrecision || pairedPreds.has(pi)) return;
    const letters = l.description.replace(/[^A-Za-z]/g, '').length;
    const dupOfMatched = pred.lines.some(
      (o, oi) =>
        oi !== pi &&
        pairedPreds.has(oi) &&
        o.invoicedQty === l.invoicedQty &&
        o.lineTotalUgx === l.lineTotalUgx &&
        descriptionSimilarity(o.description, l.description) >= 0.85,
    );
    if (FOOTER_WORDS.test(l.description)) tally('footerOrHeaderText');
    else if (letters < 3) tally('noName');
    else if (dupOfMatched) tally('duplicateOfMatched');
    else if (l.invoicedQty <= 0) tally('noQty');
    else if (l.unitCostUgx <= 0 && l.lineTotalUgx <= 0) tally('noPriceNoAmount');
    else {
      const nearTruth = tl.some((t) => descriptionSimilarity(l.description, t.description) >= 0.5);
      const agrees = l.arithmetic === 'ok';
      tally(
        `plausible${nearTruth ? 'NearTruthName' : 'NoTruthName'}${agrees ? 'Agreeing' : 'Disagreeing'}`,
      );
    }
  });
  // Row shift: do the figures of a paired row belong to a neighbouring truth row? Then say whether the
  // reader attached the right name to the wrong figures (`assembly`: the name matches this row, the
  // figures match the neighbour) or the scorer paired two lines that were the neighbour's all along
  // (`pairing`: name and figures both match the neighbour). Split by direction and by third of the invoice.
  tl.forEach((t, ti) => {
    const byContentShift = alignment.truthToPred[ti] ?? -1;
    const pi = byContentShift >= 0 ? byContentShift : (alignment.truthToPredByOrder[ti] ?? -1);
    const p = pi >= 0 ? pred.lines[pi] : undefined;
    if (!p) return;
    const figScore = (l: TruthLine): number =>
      (numEq(p.invoicedQty, num(l.qty)) ? 1 : 0) +
      (numEq(p.unitCostUgx, num(l.unit_price)) ? 1 : 0) +
      (numEq(p.lineTotalUgx, num(l.amount)) ? 1 : 0);
    if (figScore(t) >= 2) return; // the figures are this row's own
    let bestK = 0;
    let bestScore = 1;
    for (const k of [-1, 1, -2, 2]) {
      const n = tl[ti + k];
      if (!n) continue;
      const sc = figScore(n);
      if (sc > bestScore) {
        bestScore = sc;
        bestK = k;
      }
    }
    if (bestK === 0) return;
    const own = descriptionSimilarity(p.description, t.description);
    const other = descriptionSimilarity(p.description, tl[ti + bestK]?.description ?? '');
    const kind =
      own >= 0.5 && own > other ? 'assembly' : other >= 0.5 && other > own ? 'pairing' : 'unclear';
    const third = ti < tl.length / 3 ? 'top' : ti < (2 * tl.length) / 3 ? 'middle' : 'bottom';
    bump(`diag.shift.${kind}.${bestK < 0 ? 'figuresFromAbove' : 'figuresFromBelow'}.${third}`);
  });

  // Pairing diagnostics (numbers only). Offsets: how far a content pair sits from the same index.
  tl.forEach((_, ti) => {
    const pi = alignment.truthToPred[ti] ?? -1;
    if (pi < 0) return;
    const off = Math.abs(pi - ti);
    const k =
      off === 0
        ? 'diag.pairing.offset0'
        : off === 1
          ? 'diag.pairing.offset1'
          : 'diag.pairing.offset2plus';
    c.diag[k] = (c.diag[k] ?? 0) + 1;
  });
  // Rows whose (qty, amount) also occur in another truth row: figures alone cannot tell them apart.
  const seenFig = new Map<string, number>();
  for (const t of tl) {
    const key = `${String(num(t.qty))}|${String(num(t.amount))}`;
    seenFig.set(key, (seenFig.get(key) ?? 0) + 1);
  }
  const dupRows = tl.filter(
    (t) => (seenFig.get(`${String(num(t.qty))}|${String(num(t.amount))}`) ?? 0) > 1,
  ).length;
  if (dupRows > 0)
    c.diag['diag.pairing.truthRowsWithRepeatedFigures'] =
      (c.diag['diag.pairing.truthRowsWithRepeatedFigures'] ?? 0) + dupRows;
  // Positional check (equal counts only): row i read with the same qty and amount as truth row i,
  // against how many of those rows the alignment paired at the same index (content or order).
  if (pred.lines.length === tl.length && tl.length > 0) {
    tl.forEach((t, ti) => {
      const p = pred.lines[ti];
      const same =
        p !== undefined && numEq(p.invoicedQty, num(t.qty)) && numEq(p.lineTotalUgx, num(t.amount));
      if (same)
        c.diag['diag.positional.sameQtyAmount'] =
          (c.diag['diag.positional.sameQtyAmount'] ?? 0) + 1;
      if (alignment.truthToPred[ti] === ti)
        c.diag['diag.positional.alignedSameIndex'] =
          (c.diag['diag.positional.alignedSameIndex'] ?? 0) + 1;
      if (alignment.truthToPred[ti] === ti || alignment.truthToPredByOrder[ti] === ti)
        c.diag['diag.positional.pairedSameIndex'] =
          (c.diag['diag.positional.pairedSameIndex'] ?? 0) + 1;
    });
    c.diag['diag.positional.rows'] = (c.diag['diag.positional.rows'] ?? 0) + tl.length;
  }

  tl.forEach((t, ti) => {
    const byContent = alignment.truthToPred[ti] ?? -1;
    const pi = byContent >= 0 ? byContent : (alignment.truthToPredByOrder[ti] ?? -1);
    if (byContent < 0 && pi >= 0) c.lines.orderPaired += 1;
    const p = pi >= 0 ? pred.lines[pi] : undefined;
    let allOk = p !== undefined;
    const score = (
      field: FieldName,
      truthHas: boolean,
      ok: boolean,
      kindIfWrong: () => string,
      cause?: () => string,
    ): void => {
      if (!truthHas || isUncertain(t, field)) return;
      add(c.fieldsOnTruth[field], p !== undefined && ok);
      if (p) {
        add(c.fieldsOnMatched[field], ok);
        if (!ok) {
          allOk = false;
          fail(`${field}:${kindIfWrong()}`);
          if (cause) bump(`diag.cause.${field}.${cause()}`);
        }
      }
    };
    const tq = num(t.qty);
    const tu = num(t.unit_price);
    const ta = num(t.amount);
    const tf = num(t.free_qty);
    score(
      'description',
      true,
      descriptionSimilarity(p?.description ?? '', t.description) >= 0.85,
      () => classifyTextError(p?.description ?? '', t.description),
    );
    const near = [...tl.slice(Math.max(0, ti - 2), ti), ...tl.slice(ti + 1, ti + 3)];
    score(
      'qty',
      tq !== null,
      numEq(p?.invoicedQty ?? null, tq),
      () => classifyNumberError(p?.invoicedQty ?? 0, tq ?? 0),
      () => causeOf('qty', t, near, { qty: p?.invoicedQty }),
    );
    score('freeQty', tf !== null && tf > 0, numEq(p?.freeQty ?? null, tf), () =>
      classifyNumberError(p?.freeQty ?? 0, tf ?? 0),
    );
    score(
      'unitPrice',
      tu !== null,
      numEq(p?.unitCostUgx ?? null, tu),
      () => classifyNumberError(p?.unitCostUgx ?? 0, tu ?? 0),
      () => causeOf('unitPrice', t, near, { rate: p?.unitCostUgx }),
    );
    score(
      'amount',
      ta !== null,
      numEq(p?.lineTotalUgx ?? null, ta),
      () => classifyNumberError(p?.lineTotalUgx ?? 0, ta ?? 0),
      () => causeOf('amount', t, near, { amount: p?.lineTotalUgx }),
    );
    const tb = t.batch?.trim() ?? '';
    const batchOk = batchNoKey(p?.batchNo) === batchNoKey(tb);
    score(
      'batch',
      tb !== '',
      batchOk,
      () => {
        const pk = batchNoKey(p?.batchNo);
        return classifyTextError(pk, batchNoKey(tb));
      },
      () => causeOf('batch', t, near, { batch: p?.batchNo }),
    );
    const te = t.expiry?.trim() ?? '';
    const predYm = p?.expiryDate ? normalizeExpiryYearMonth(p.expiryDate) : null;
    score(
      'expiry',
      te !== '',
      predYm === te,
      () => (predYm ? 'wrong_date' : 'read_as_empty'),
      () => causeOf('expiry', t, near, { ym: predYm }),
    );
    if (p) {
      if (tb === '' && !isUncertain(t, 'batch')) {
        add(c.invented.batch, batchNoKey(p.batchNo) !== '');
      }
      if (te === '' && !isUncertain(t, 'expiry')) add(c.invented.expiry, predYm !== null);
      add(c.lines.exact, allOk && byContent >= 0);
    } else {
      add(c.lines.exact, false);
    }

    // Arithmetic ---------------------------------------------------------------------------
    if (tq !== null && tu !== null && ta !== null) {
      add(c.arithmetic.truthConsistent, Math.abs(tq * tu - ta) <= Math.max(1, ta * 0.005));
    }
    if (p && p.invoicedQty > 0 && p.unitCostUgx > 0 && p.lineTotalUgx > 0) {
      const consistent =
        Math.abs(p.invoicedQty * p.unitCostUgx - p.lineTotalUgx) <=
        Math.max(1, p.lineTotalUgx * 0.005);
      add(c.arithmetic.predConsistent, consistent);
      const wrong =
        (tq !== null && !numEq(p.invoicedQty, tq)) ||
        (tu !== null && !numEq(p.unitCostUgx, tu)) ||
        (ta !== null && !numEq(p.lineTotalUgx, ta));
      if (p.arithmetic) {
        if (p.arithmetic === 'mismatch') add(c.arithmetic.flagPrecision, wrong);
        if (wrong) add(c.arithmetic.flagRecall, p.arithmetic === 'mismatch');
      }
    }
    if (p?.batchStruck) {
      c.struckBatch.flagged++;
      if (!batchOk) c.struckBatch.flaggedWrong++;
    }

    // Product matching ---------------------------------------------------------------------
    if (matcher && p) {
      const predIds = matcher(p.description);
      if (t.product_id) {
        add(c.matching.top1, predIds[0] === t.product_id);
        add(c.matching.top3, predIds.slice(0, 3).includes(t.product_id));
        const truthIds = matcher(t.description);
        add(c.matching.truthTop1, truthIds[0] === t.product_id);
        add(c.matching.truthTop3, truthIds.slice(0, 3).includes(t.product_id));
      } else {
        const truthIds = matcher(t.description);
        if (truthIds[0] !== undefined) {
          add(c.matching.agreeTop1, predIds[0] === truthIds[0]);
          add(c.matching.agreeIn3, predIds.slice(0, 3).includes(truthIds[0]));
        }
      }
    }
  });

  // Sum of the predicted lines against the predicted/declared total.
  if (predAll.lines.length > 0 && predAll.totalUgx > 0) {
    const sum = predAll.lines.reduce((s, l) => s + l.lineTotalUgx, 0);
    add(
      c.arithmetic.sumMatchesTotal,
      Math.abs(sum - predAll.totalUgx) <= Math.max(1, predAll.totalUgx * 0.005),
    );
  }
  return c;
}

// ------------------------------------------------------------------------------------------
// Aggregation into the shareable shape
// ------------------------------------------------------------------------------------------

export interface Rate {
  n: number;
  ok: number;
  rate: number | null;
}
const R = (c: Counter): Rate => ({ n: c.n, ok: c.ok, rate: rate(c) });

export interface Metrics {
  invoices: number;
  header: { supplierMatch: Rate; invoiceNo: Rate; date: Rate; grandTotal: Rate };
  lines: {
    truth: number;
    predicted: number;
    matched: number;
    /** Truth lines scored for fields through order pairing only (not counted in matched/recall). */
    orderPaired: number;
    /** Pairing method: order-preserving on description and figures, plus order-only in equal gaps. */
    pairing: string;
    recall: number | null;
    precision: number | null;
    exactLine: Rate;
  };
  fieldsOnMatched: Record<FieldName, Rate>;
  fieldsOnTruth: Record<FieldName, Rate>;
  invented: { batch: Rate; expiry: Rate };
  arithmetic: {
    predConsistent: Rate;
    truthConsistent: Rate;
    sumMatchesTotal: Rate;
    flagPrecision: Rate;
    flagRecall: Rate;
  };
  struckBatch: { flagged: number; flaggedWrong: number };
  matching: {
    top1: Rate;
    top3: Rate;
    truthTop1: Rate;
    truthTop3: Rate;
    agreeTop1: Rate;
    agreeIn3: Rate;
  };
  /** Failure kinds and counts: no invoice text or values. */
  failures: Record<string, number>;
  diag: Record<string, number>;
}

export function summarize(c: InvoiceCounts, invoices: number): Metrics {
  const fieldMap = (src: Record<FieldName, Counter>): Record<FieldName, Rate> =>
    Object.fromEntries(FIELD_NAMES.map((f) => [f, R(src[f])])) as Record<FieldName, Rate>;
  return {
    invoices,
    header: {
      supplierMatch: R(c.header.supplier),
      invoiceNo: R(c.header.invoiceNo),
      date: R(c.header.date),
      grandTotal: R(c.header.grandTotal),
    },
    lines: {
      truth: c.lines.truth,
      predicted: c.lines.predicted,
      matched: c.lines.matched,
      orderPaired: c.lines.orderPaired,
      pairing: 'order+content',
      recall: c.lines.truth ? c.lines.matched / c.lines.truth : null,
      precision: c.lines.precisionPredicted
        ? c.lines.precisionMatched / c.lines.precisionPredicted
        : null,
      exactLine: R(c.lines.exact),
    },
    fieldsOnMatched: fieldMap(c.fieldsOnMatched),
    fieldsOnTruth: fieldMap(c.fieldsOnTruth),
    invented: { batch: R(c.invented.batch), expiry: R(c.invented.expiry) },
    arithmetic: {
      predConsistent: R(c.arithmetic.predConsistent),
      truthConsistent: R(c.arithmetic.truthConsistent),
      sumMatchesTotal: R(c.arithmetic.sumMatchesTotal),
      flagPrecision: R(c.arithmetic.flagPrecision),
      flagRecall: R(c.arithmetic.flagRecall),
    },
    struckBatch: { ...c.struckBatch },
    matching: {
      top1: R(c.matching.top1),
      top3: R(c.matching.top3),
      truthTop1: R(c.matching.truthTop1),
      truthTop3: R(c.matching.truthTop3),
      agreeTop1: R(c.matching.agreeTop1),
      agreeIn3: R(c.matching.agreeIn3),
    },
    failures: Object.fromEntries(Object.entries(c.failures).sort(([a], [b]) => a.localeCompare(b))),
    diag: Object.fromEntries(Object.entries(c.diag).sort(([a], [b]) => a.localeCompare(b))),
  };
}
