/**
 * Pure pieces of the cloud-reader A/B eval (scripts/reader-ab-eval.mjs): truth loading and
 * selection, line alignment, field scoring, aggregation, the cluster bootstrap and the
 * non-inferiority verdict. No network, no file writes, no invoice content in anything it returns
 * except `scorePage().debug`, which the CLI writes only when `--debug-file` is given.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// ------------------------------------------------------------------ constants (pre-registered)

/** Sonnet 5.5, USD per million tokens. Batch calls cost half. */
export const RATES = { inputPerM: 2, outputPerM: 10, batchFactor: 0.5 };
export const BOOTSTRAP_RESAMPLES = 10_000;
export const BOOTSTRAP_SEED = 20261204;
/** Percentage points: an arm passes when the UPPER bound of its 95% CI of (arm - A) is below this. */
export const NON_INFERIORITY_MARGIN_PP = 0.5;
export const DEFAULT_DESCRIPTION_THRESHOLD = 0.8;
/** Below this a predicted line is not the same line as a truth line, whatever the order. */
export const ALIGN_MIN_SCORE = 0.4;

export const ARMS = {
  A: { format: 'json', thinking: 'adaptive' },
  B: { format: 'compact', thinking: 'adaptive' },
  C: { format: 'compact', thinking: 'disabled' },
};

export const FIELDS = [
  'description',
  'qty',
  'free_qty',
  'batch',
  'batch_lenient',
  'expiry',
  'unit_price',
  'amount',
];
/** The cells that make up "overall" (batch counted once, exact). */
const OVERALL_FIELDS = [
  'description',
  'qty',
  'free_qty',
  'batch',
  'expiry',
  'unit_price',
  'amount',
];
/** Metrics that decide PASS/FAIL. batch_lenient, extra lines, parse failures, page rate: reported only. */
export const GATING = [
  'description',
  'qty',
  'free_qty',
  'batch',
  'expiry',
  'unit_price',
  'amount',
  'overall',
  'missed_lines',
  'truncation',
];
export const METRICS = [
  ...FIELDS,
  'overall',
  'missed_lines',
  'extra_lines',
  'truncation',
  'parse_failure',
  'api_error',
  'pages_not_fully_correct',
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

/** Reads every `*.json` of a folder (sorted). Errors name the index, never the file. */
export function loadTruthDir(dir, limit = null) {
  const names = readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.json'))
    .sort();
  const out = [];
  const skipped = {};
  let unreadable = 0;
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
    out.push(t);
    if (limit !== null && out.length >= limit) break;
  }
  return { invoices: out, skipped, unreadable };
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

/** The pages of the truth, as 0-based image indexes (a truth file may count pages from 0 or 1). */
export function truthLinesByImage(invoice) {
  const lines = invoice.line_items;
  const zeroBased = lines.some((l) => Number(l.page) === 0);
  const by = new Map();
  for (const l of lines) {
    const idx = Number(l.page) - (zeroBased ? 0 : 1);
    if (!Number.isInteger(idx) || idx < 0 || idx >= invoice.images.length) continue;
    if (!by.has(idx)) by.set(idx, []);
    by.get(idx).push(l);
  }
  return by;
}

/**
 * Scores the lines the app received for one page (`predLines` are `normalizeInvoicePage` lines)
 * against the truth lines of that page. `predLines` null = the call gave nothing usable (every
 * truth line is then missed). `full`: extra predicted lines count only for a fully transcribed
 * invoice (a partial truth cannot say a line is extra).
 */
export function scorePage(
  truthLines,
  predLines,
  { full, descThreshold = DEFAULT_DESCRIPTION_THRESHOLD },
) {
  const cells = emptyCells();
  const res = {
    cells,
    truthLines: truthLines.length,
    predLines: predLines ? predLines.length : 0,
    matched: 0,
    missed: truthLines.length,
    extra: 0,
    pageCorrect: false,
    /** truth index -> { field: boolean (correct) } for the run-to-run noise measure. */
    perLine: new Map(),
    debug: [],
  };
  if (!predLines) return res;
  const pairs = alignLines(truthLines, predLines);
  res.matched = pairs.length;
  res.missed = truthLines.length - pairs.length;
  res.extra = full ? predLines.length - pairs.length : 0;
  let allCorrect = res.missed === 0 && res.extra === 0;
  for (const [ti, pi] of pairs) {
    const t = truthLines[ti];
    const p = predLines[pi];
    const skip = uncertainFields(t);
    const ok = {
      description: descSimilarity(t.description, p.description) >= descThreshold,
      qty: numEq(t.qty, p.qty),
      free_qty: numEq(t.free_qty, p.freeQty),
      batch: batchExact(t.batch, p.batchNo),
      batch_lenient: batchLenient(t.batch, p.batchNo),
      expiry: expiryEq(t.expiry, p.expiryDate),
      unit_price: numEq(t.unit_price, p.unitCost),
      amount: numEq(t.amount, p.lineTotal),
    };
    const line = {};
    for (const f of FIELDS) {
      if (skip.has(f)) continue;
      cells[f].n++;
      if (!ok[f]) cells[f].e++;
      line[f] = ok[f];
      if (f !== 'batch_lenient' && !ok[f]) allCorrect = false;
    }
    res.perLine.set(ti, line);
    res.debug.push({ truthIndex: ti, predIndex: pi, ok, truth: t, pred: p });
  }
  res.pageCorrect = allCorrect;
  return res;
}

/** The additive counts of one model call, in the shape the aggregator wants. */
export function callCounts({ page, status }) {
  // status: 'ok' | 'truncated' | 'parse_failure' | 'api_error'
  const c = Object.fromEntries(METRICS.map((m) => [m, { e: 0, n: 0 }]));
  for (const f of FIELDS) c[f] = { ...page.cells[f] };
  c.overall = { e: 0, n: 0 };
  for (const f of OVERALL_FIELDS) {
    c.overall.e += page.cells[f].e;
    c.overall.n += page.cells[f].n;
  }
  c.missed_lines = { e: page.missed, n: page.truthLines };
  c.extra_lines = { e: page.extra, n: page.predLines };
  c.truncation = { e: status === 'truncated' ? 1 : 0, n: 1 };
  c.parse_failure = { e: status === 'parse_failure' ? 1 : 0, n: 1 };
  c.api_error = { e: status === 'api_error' ? 1 : 0, n: 1 };
  c.pages_not_fully_correct = { e: page.pageCorrect ? 0 : 1, n: 1 };
  return c;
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
  const result = { reference, margin_pp: margin, arms: {} };
  for (const arm of arms) {
    const rates = {};
    for (const m of METRICS) {
      const { rate, cells } = pooledRate(averages[arm], m);
      rates[m] = { rate_pct: rate, cells };
    }
    const entry = { rates, vs_reference: null };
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
