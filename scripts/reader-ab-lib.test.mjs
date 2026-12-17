import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  FIELDS,
  alignLines,
  analyse,
  bootstrapDiff,
  callCost,
  callCounts,
  damerauLevenshtein,
  descSimilarity,
  headerCounts,
  pageHeaderStates,
  parseTruthDate,
  placebo,
  supplierMatches,
  supplierTokensMatch,
  truthDateIssues,
  truthHeader,
  withHeader,
  loadTruthDir,
  normalizeTruthImages,
  resolveImagePath,
  makeRng,
  perInvoiceAverages,
  runToRunNoise,
  scorePage,
  truthLinesByImage,
  uncertainFields,
} from './reader-ab-lib.mjs';

// Synthetic content only: invented names, batches and prices.
const T = (description, qty, amount, over = {}) => ({
  page: 1,
  description,
  qty,
  free_qty: null,
  batch: 'ZZ100',
  expiry: '2028-01',
  unit_price: amount / qty,
  amount,
  ...over,
});
/** A predicted line in the shape the app receives. */
const P = (description, qty, amount, over = {}) => ({
  description,
  packText: '',
  qty,
  freeQty: 0,
  batchNo: 'ZZ100',
  expiryDate: '2028-01',
  unitCost: amount / qty,
  lineTotal: amount,
  ...over,
});

const truth = [
  T('ALPHAZOL 500MG CAPS', 5, 60000),
  T('BETAMED SYRUP 100ML', 3, 24000),
  T('GAMMA TABS 250MG', 2, 14000),
];

test('alignment follows order and fuzzy descriptions, not the index', () => {
  const pred = [
    P('EXTRA UNRELATED ROW', 1, 5),
    P('Alphazol 500 mg caps', 5, 60000),
    P('BETAMED SYRUP 100ML', 3, 24000),
    P('GAMMA TABS 250MG', 2, 14000),
  ];
  assert.deepEqual(alignLines(truth, pred), [
    [0, 1],
    [1, 2],
    [2, 3],
  ]);
});

test('alignment keeps order: a swapped pair cannot both match', () => {
  const pairs = alignLines(
    [T('AAA ONE', 1, 10), T('BBB TWO', 1, 20)],
    [P('BBB TWO', 1, 20), P('AAA ONE', 1, 10)],
  );
  assert.equal(pairs.length, 1);
});

test('description similarity is token based and case/punctuation blind', () => {
  assert.equal(descSimilarity('Alphazol 500mg', 'ALPHAZOL, 500MG'), 1);
  assert.equal(descSimilarity('', ''), 1);
  assert.ok(descSimilarity('alphazol 500mg caps', 'betamed syrup') < 0.2);
});

test('a perfect page has no errors, missed or extra lines', () => {
  const pred = truth.map((t) => P(t.description, t.qty, t.amount));
  const r = scorePage(truth, pred, { full: true });
  assert.equal(r.missed, 0);
  assert.equal(r.extra, 0);
  assert.equal(r.pageCorrect, true);
  for (const f of ['description', 'qty', 'batch', 'expiry', 'unit_price', 'amount']) {
    assert.deepEqual(r.cells[f], { e: 0, n: 3 });
  }
});

test('numeric equality, free_qty null = 0, batch exact vs lenient, expiry month', () => {
  const pred = [
    P('ALPHAZOL 500MG CAPS', 5, 60001), // amount wrong
    P('BETAMED SYRUP 100ML', 3, 24000, { batchNo: 'zz100' }), // batch case differs
    P('GAMMA TABS 250MG', 2, 14000, { batchNo: ' ZZ100 ', expiryDate: '2028-02', freeQty: 1 }),
  ];
  const r = scorePage(truth, pred, { full: true });
  assert.deepEqual(r.cells.amount, { e: 1, n: 3 });
  assert.deepEqual(r.cells.batch, { e: 1, n: 3 }); // exact: case-sensitive, trimmed
  assert.deepEqual(r.cells.batch_lenient, { e: 0, n: 3 });
  assert.deepEqual(r.cells.expiry, { e: 1, n: 3 });
  assert.deepEqual(r.cells.free_qty, { e: 1, n: 3 });
  assert.equal(r.pageCorrect, false);
});

test('fields marked uncertain in the truth are excluded', () => {
  const t = [T('ALPHAZOL 500MG CAPS', 5, 60000, { uncertain: ['batch', 'unitCost'] })];
  const r = scorePage(t, [P('ALPHAZOL 500MG CAPS', 5, 60000, { batchNo: 'WRONG', unitCost: 1 })], {
    full: true,
  });
  assert.deepEqual(r.cells.batch, { e: 0, n: 0 });
  assert.deepEqual(r.cells.batch_lenient, { e: 0, n: 0 });
  assert.deepEqual(r.cells.unit_price, { e: 0, n: 0 });
  assert.deepEqual(r.cells.qty, { e: 0, n: 1 });
  assert.equal(uncertainFields({ uncertain: true }).has('amount'), true);
});

test('missed and extra lines; a partial truth gives no extra penalty; an unusable call misses all', () => {
  const pred = [P('ALPHAZOL 500MG CAPS', 5, 60000), P('SOMETHING ELSE ENTIRELY', 9, 99)];
  const full = scorePage(truth, pred, { full: true });
  assert.equal(full.missed, 2);
  assert.equal(full.extra, 1);
  const partial = scorePage(truth, pred, { full: false });
  assert.equal(partial.extra, 0);
  const none = scorePage(truth, null, { full: true });
  assert.equal(none.missed, 3);
  assert.equal(none.matched, 0);
});

test('description threshold is applied', () => {
  const pred = [P('ALPHAZOL 500MG', 5, 60000)];
  const t = [T('ALPHAZOL 500MG CAPS', 5, 60000)];
  assert.equal(scorePage(t, pred, { full: false, descThreshold: 0.8 }).cells.description.e, 0);
  assert.equal(scorePage(t, pred, { full: false, descThreshold: 0.95 }).cells.description.e, 1);
});

test('truth pages: 1-based, 0-based only if a real 0 occurs, null is not 0, odd pages counted', () => {
  const keys = (inv) => [...truthLinesByImage(inv).by.keys()];
  const inv = { images: ['a', 'b'], line_items: [{ page: 1 }, { page: 2 }, { page: 9 }] };
  assert.deepEqual(keys(inv), [0, 1]);
  assert.equal(truthLinesByImage(inv).unscorable, 1);
  const zero = { images: ['a', 'b'], line_items: [{ page: 0 }, { page: 1 }] };
  assert.deepEqual(keys(zero), [0, 1]);
  // A null page must not flip a 1-based invoice to 0-based, and is counted, not dropped silently.
  const withNull = { images: ['a', 'b'], line_items: [{ page: null }, { page: 1 }, { page: 2 }] };
  assert.deepEqual(keys(withNull), [0, 1]);
  assert.equal(truthLinesByImage(withNull).unscorable, 1);
  // A single-image invoice puts page-less lines on its one image.
  const single = { images: ['a'], line_items: [{ description: 'x' }, { page: null }] };
  assert.equal(truthLinesByImage(single).by.get(0).length, 2);
  assert.equal(truthLinesByImage(single).unscorable, 0);
});

test('truth lines are sorted by row_no inside a page before alignment', () => {
  const inv = {
    images: ['a'],
    line_items: [
      { page: 1, row_no: 3, description: 'C' },
      { page: 1, row_no: 1, description: 'A' },
      { page: 1, row_no: 2, description: 'B' },
    ],
  };
  assert.deepEqual(
    truthLinesByImage(inv)
      .by.get(0)
      .map((l) => l.description),
    ['A', 'B', 'C'],
  );
});

test('truth loading keeps only fully / partly transcribed invoices', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-truth-'));
  const w = (n, status) =>
    writeFileSync(
      join(dir, n),
      JSON.stringify({ images: ['x.jpg'], line_items: [], line_items_status: status }),
    );
  w('1.json', 'fully transcribed');
  w('2.json', 'Partly transcribed (first 10 rows)');
  w('3.json', 'not transcribed');
  w('4.json', 'illegible');
  writeFileSync(join(dir, '5.json'), '{broken');
  const r = loadTruthDir(dir);
  assert.equal(r.invoices.length, 2);
  assert.deepEqual(r.skipped, { not: 1, illegible: 1 });
  assert.equal(r.unreadable, 1);
  assert.equal(loadTruthDir(dir, 1).invoices.length, 1);
});

test('cost: $2/M in, $10/M out, half for batch', () => {
  const u = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
  assert.equal(callCost(u, false), 12);
  assert.equal(callCost(u, true), 6);
});

// ---- bootstrap

/** n invoices, 20 cells each; arm a errs on `ea`, arm b on `eb` of them. */
const units = (n, ea, eb) =>
  Array.from({ length: n }, () => ({ a: { e: ea, n: 20 }, b: { e: eb, n: 20 } }));

test('the generator is seeded and repeatable', () => {
  const x = makeRng(7);
  const y = makeRng(7);
  assert.deepEqual([x(), x(), x()], [y(), y(), y()]);
});

test('known difference: the CI excludes 0 and the estimate is right', () => {
  // b errs on 3-5 of 20 cells, a on 0-1: about +17.5 pp, and the gap differs between invoices.
  const u = Array.from({ length: 40 }, (_, i) => ({
    a: { e: i % 2, n: 20 },
    b: { e: 3 + (i % 3), n: 20 },
  }));
  const r = bootstrapDiff(u);
  // 40 invoices: a errs 20 of 800 cells, b errs 160 (3+0, 3+1, 3+2 over 14/13/13 invoices).
  assert.ok(
    Math.abs(r.estimate - (100 * (3 * 40 + 13 + 26) - 100 * 20) / 800) < 1e-9,
    String(r.estimate),
  );
  assert.ok(r.lo > 0, `lo ${r.lo}`);
  assert.ok(r.hi > r.lo);
  assert.equal(r.resamples, 10_000);
});

test('no difference: the CI contains 0', () => {
  const u = Array.from({ length: 40 }, (_, i) => ({
    a: { e: i % 4, n: 20 },
    b: { e: (i + 1) % 4, n: 20 },
  }));
  const r = bootstrapDiff(u);
  assert.ok(r.lo <= 0 && r.hi >= 0, `[${r.lo}, ${r.hi}]`);
});

test('same seed, same interval; identical arms give exactly 0', () => {
  const u = units(15, 2, 3);
  assert.deepEqual(bootstrapDiff(u), bootstrapDiff(u));
  const same = bootstrapDiff(units(15, 2, 2));
  assert.deepEqual([same.estimate, same.lo, same.hi], [0, 0, 0]);
});

// ---- analysis

const counts = (page, status = 'ok') => callCounts({ page: fakePage(page), status });
const fakePage = ({ errs = 0, cells = 20, missed = 0, truthLines = 10 }) => {
  const c = Object.fromEntries(FIELDS.map((f) => [f, { e: 0, n: 0 }]));
  c.qty = { e: errs, n: cells };
  return {
    cells: c,
    missed,
    truthLines,
    extra: 0,
    extraDen: truthLines,
    predLines: truthLines,
    pageCorrect: errs === 0 && missed === 0,
  };
};

function runsFor(arm, perInvoice) {
  return perInvoice.flatMap((spec, invoice) =>
    [0, 1, 2].map((repeat) => ({ invoice, arm, repeat, counts: counts(spec) })),
  );
}

test('analyse: equal arms PASS; a clearly worse arm FAILS and a better one passes', () => {
  const n = 30;
  const a = runsFor(
    'A',
    Array.from({ length: n }, () => ({ errs: 1 })),
  );
  const same = runsFor(
    'B',
    Array.from({ length: n }, () => ({ errs: 1 })),
  );
  const worse = runsFor(
    'C',
    Array.from({ length: n }, (_, i) => ({ errs: 1 + (i % 2 === 0 ? 3 : 2) })),
  );
  const res = analyse(perInvoiceAverages([...a, ...same, ...worse]));
  assert.equal(res.arms.B.vs_reference.verdict, 'PASS');
  assert.equal(res.arms.C.vs_reference.verdict, 'FAIL');
  const qty = res.arms.C.vs_reference.metrics.qty;
  assert.ok(qty.ci95_pp[0] > 0, 'known worse arm: CI excludes 0');
  assert.equal(qty.non_inferior, false);
  assert.equal(res.arms.A.vs_reference, null);
});

test('analyse: more missed lines or truncations fail the rule too', () => {
  const n = 30;
  const a = runsFor(
    'A',
    Array.from({ length: n }, () => ({ errs: 0, missed: 0 })),
  );
  const b = runsFor(
    'B',
    Array.from({ length: n }, () => ({ errs: 0, missed: 2 })),
  );
  const res = analyse(perInvoiceAverages([...a, ...b]));
  assert.equal(res.arms.B.vs_reference.verdict, 'FAIL');
  assert.equal(res.arms.B.vs_reference.metrics.missed_lines.non_inferior, false);
  const tr = [
    ...runsFor(
      'A',
      Array.from({ length: n }, () => ({ errs: 0 })),
    ),
    ...Array.from({ length: n }, (_, invoice) => ({
      invoice,
      arm: 'B',
      repeat: 0,
      counts: counts({ errs: 0 }, 'truncated'),
    })),
  ];
  assert.equal(
    analyse(perInvoiceAverages(tr)).arms.B.vs_reference.metrics.truncation.non_inferior,
    false,
  );
});

test('the analysis output carries no invoice content', () => {
  const pred = truth.map((t) => P(t.description, t.qty, t.amount));
  const page = scorePage(truth, pred, { full: true });
  const runs = [0, 1].flatMap((invoice) =>
    ['A', 'B'].map((arm) => ({
      invoice,
      arm,
      repeat: 0,
      counts: callCounts({ page, status: 'ok' }),
    })),
  );
  const text = JSON.stringify(analyse(perInvoiceAverages(runs)));
  for (const secret of ['ALPHAZOL', 'BETAMED', 'ZZ100', '60000', '2028-01']) {
    assert.ok(!text.includes(secret), secret);
  }
});

test('run-to-run noise counts disagreements between repeats of one arm', () => {
  const rep = (...oks) => new Map(oks.map((ok, i) => [`0:${i}:qty`, ok]));
  const noise = runToRunNoise({
    A: {
      0: [rep(true, true, true, true), rep(true, true, true, false)],
      1: [rep(true, true), rep(true, true)],
    },
  });
  // invoice 0: 1 of 4 cells disagrees; invoice 1: 0 of 2. Pooled 1/6.
  assert.ok(Math.abs(noise.A.disagreement_pct - 100 / 6) < 0.01);
  assert.equal(noise.A.invoices, 2);
});

// ---- review fixes

test('a failed/truncated page counts every truth cell as an error: denominators match across arms', () => {
  const ok = scorePage(
    truth,
    truth.map((t) => P(t.description, t.qty, t.amount)),
    { full: true },
  );
  const failed = scorePage(truth, null, { full: true });
  for (const f of [
    'description',
    'pack',
    'qty',
    'free_qty',
    'batch',
    'expiry',
    'unit_price',
    'amount',
  ]) {
    assert.equal(failed.cells[f].n, ok.cells[f].n, f);
    assert.equal(failed.cells[f].e, failed.cells[f].n, f);
  }
  const a = callCounts({ page: ok, status: 'ok' });
  const c = callCounts({ page: failed, status: 'truncated' });
  assert.equal(c.overall.n, a.overall.n);
  assert.equal(c.overall.e, c.overall.n);
  assert.equal(c.truncation.e, 1);
  assert.equal(c.extra_lines.n, a.extra_lines.n);
});

test('an arm that truncates on one invoice is worse, not better, per field', () => {
  const page = scorePage(
    truth,
    truth.map((t) => P(t.description, t.qty, t.amount)),
    { full: true },
  );
  const bad = scorePage(truth, null, { full: true });
  const runs = [];
  for (let inv = 0; inv < 4; inv++) {
    runs.push({ invoice: inv, arm: 'A', repeat: 0, counts: callCounts({ page, status: 'ok' }) });
    runs.push({
      invoice: inv,
      arm: 'C',
      repeat: 0,
      counts:
        inv === 0
          ? callCounts({ page: bad, status: 'truncated' })
          : callCounts({ page, status: 'ok' }),
    });
  }
  const res = analyse(perInvoiceAverages(runs));
  const m = res.arms.C.vs_reference.metrics;
  assert.ok(m.qty.diff_pp > 0, `qty ${m.qty.diff_pp}`);
  assert.ok(m.overall.diff_pp > 0);
  assert.equal(res.arms.C.vs_reference.verdict, 'FAIL');
});

test('pack is scored per line (case and spaces ignored)', () => {
  const t = [T('ALPHAZOL 500MG CAPS', 5, 60000, { pack: '10 x 10' })];
  assert.deepEqual(
    scorePage(t, [P('ALPHAZOL 500MG CAPS', 5, 60000, { packText: '10X10' })], { full: true }).cells
      .pack,
    { e: 0, n: 1 },
  );
  assert.deepEqual(
    scorePage(t, [P('ALPHAZOL 500MG CAPS', 5, 60000, { packText: '' })], { full: true }).cells.pack,
    { e: 1, n: 1 },
  );
});

test('header fields: supplier similarity, number exact, date and rounded total; merged like the app', () => {
  const th = truthHeader({
    supplier: 'Test Supplies Ltd',
    invoice_number: ' T-0001 ',
    invoice_date: '2026-11-30',
    totals: { total: '98,000' },
  });
  assert.deepEqual(th, {
    supplier: 'Test Supplies Ltd',
    invoice_number: 'T-0001',
    invoice_date: '2026-11-30',
    total: 98000,
  });
  const good = {
    supplier: 'TEST SUPPLIES LTD',
    invoiceNo: 'T-0001',
    invoiceDate: '2026-11-30',
    total: 98000,
  };
  assert.deepEqual(Object.values(pageHeaderStates(th, good)), ['match', 'match', 'match', 'match']);
  const bad = {
    supplier: 'Other Co',
    invoiceNo: 't-0001',
    invoiceDate: '2026-11-01',
    total: 98001,
  };
  assert.deepEqual(Object.values(pageHeaderStates(th, bad)), [
    'mismatch',
    'mismatch',
    'mismatch',
    'mismatch',
  ]);
  // Page 2 supplies the total (the LAST total wins); page 1 supplies the rest.
  const p1 = pageHeaderStates(th, { ...good, total: null });
  const p2 = pageHeaderStates(th, { supplier: '', invoiceNo: '', invoiceDate: null, total: 98000 });
  const merged = headerCounts(th, [p1, p2]);
  for (const f of ['supplier', 'invoice_number', 'invoice_date', 'total']) {
    assert.deepEqual(merged[f], { e: 0, n: 1 }, f);
  }
  // Nothing readable at all: every scorable header field is an error.
  const none = headerCounts(th, [pageHeaderStates(th, null)]);
  assert.deepEqual(none.total, { e: 1, n: 1 });
  // A truth without a header field leaves that field unscored.
  assert.deepEqual(headerCounts(truthHeader({}), [{}]).supplier, { e: 0, n: 0 });
  const counts = withHeader(
    callCounts({ page: scorePage(truth, null, { full: true }), status: 'ok' }),
    none,
  );
  assert.deepEqual(counts.supplier, { e: 1, n: 1 });
});

test('a compact arm that garbles the header fails the header gate', () => {
  const th = truthHeader({
    supplier: 'S One',
    invoice_number: 'N1',
    invoice_date: '2026-01-01',
    totals: 100,
  });
  const page = scorePage(
    truth,
    truth.map((t) => P(t.description, t.qty, t.amount)),
    { full: true },
  );
  const mk = (arm, inv, good) => ({
    invoice: inv,
    arm,
    repeat: 0,
    counts: withHeader(
      callCounts({ page, status: 'ok' }),
      headerCounts(th, [
        pageHeaderStates(
          th,
          good
            ? { supplier: 'S One', invoiceNo: 'N1', invoiceDate: '2026-01-01', total: 100 }
            : { supplier: 'S One', invoiceNo: 'N1', invoiceDate: '2026-01-01', total: 10 },
        ),
      ]),
    ),
  });
  const runs = [];
  for (let i = 0; i < 20; i++) runs.push(mk('A', i, true), mk('B', i, false));
  const res = analyse(perInvoiceAverages(runs));
  assert.equal(res.arms.B.vs_reference.metrics.total.non_inferior, false);
  assert.equal(res.arms.B.vs_reference.verdict, 'FAIL');
});

test('extra lines are gated over truth lines of fully transcribed invoices', () => {
  const full = scorePage(
    truth,
    [...truth.map((t) => P(t.description, t.qty, t.amount)), P('SUBTOTAL ROW XYZ', 1, 5)],
    { full: true },
  );
  assert.equal(full.extra, 1);
  assert.equal(callCounts({ page: full, status: 'ok' }).extra_lines.n, 3);
  const part = scorePage(truth, [P('SUBTOTAL ROW XYZ', 1, 5)], { full: false });
  assert.equal(callCounts({ page: part, status: 'ok' }).extra_lines.n, 0);
});

test('weighting: pooled ratio of sums, not the mean of per-invoice rates', () => {
  // Invoice 1: 1000 cells, b errs 10 more than a (1 pp). Invoice 2: 10 cells, b errs 5 more (50 pp).
  // Ratio of sums: 15 / 1010 = 1.485 pp. Mean of rates would be 25.5 pp.
  const u = [
    { a: { e: 0, n: 1000 }, b: { e: 10, n: 1000 } },
    { a: { e: 0, n: 10 }, b: { e: 5, n: 10 } },
  ];
  const r = bootstrapDiff(u, { resamples: 10 });
  assert.ok(Math.abs(r.estimate - (100 * 15) / 1010) < 1e-9, String(r.estimate));
});

test('placebo: A repeat 0 vs repeat 1 in pp; null with one repeat', () => {
  const mk = (repeat, errs) => ({ invoice: 0, arm: 'A', repeat, counts: counts({ errs }) });
  const runs = [];
  for (let i = 0; i < 20; i++) {
    runs.push({ ...mk(0, i % 2), invoice: i }, { ...mk(1, (i + 1) % 2), invoice: i });
  }
  const pl = placebo(runs);
  assert.equal(pl.invoices, 20);
  assert.ok(Math.abs(pl.metrics.qty.diff_pp) < 1e-9);
  assert.equal(placebo(runs.filter((r) => r.repeat === 0)), null);
});

test('the analysis states the one-sided alpha and the resamples used', () => {
  const runs = [0, 1, 2].flatMap((i) => [
    { invoice: i, arm: 'A', repeat: 0, counts: counts({ errs: 1 }) },
    { invoice: i, arm: 'B', repeat: 0, counts: counts({ errs: 1 }) },
  ]);
  const res = analyse(perInvoiceAverages(runs));
  assert.match(res.test, /one-sided alpha = 0\.025/);
  assert.equal(res.arms.B.vs_reference.metrics.qty.resamples_used, 10000);
});

test('the eval resizes exactly like the app (pinned to packages/reader-kit/src/reading/resize.ts)', () => {
  const app = readFileSync(
    new URL('../packages/reader-kit/src/reading/resize.ts', import.meta.url),
    'utf8',
  );
  const evalSrc = readFileSync(new URL('./reader-ab-eval.mjs', import.meta.url), 'utf8');
  const norm = (s) => s.replace(/\s+/g, '').replace(/longEdge/g, 'edge');
  for (const piece of [
    'const scale = Math.min(1, longEdge / Math.max(bitmap.width, bitmap.height));',
    'const w = Math.max(1, Math.round(bitmap.width * scale));',
    'const h = Math.max(1, Math.round(bitmap.height * scale));',
    "{ type: 'image/jpeg', quality }",
  ]) {
    assert.ok(norm(app).includes(norm(piece)), `app: ${piece}`);
    const inEval = piece.replace('quality }', 'quality: 0.85 }');
    assert.ok(norm(evalSrc).includes(norm(inEval)), `eval: ${piece}`);
  }
  assert.ok(app.includes('quality = 0.85'));
});

test('truth images may be objects {file, page, role}: ordered by page, duplicates skipped', () => {
  assert.deepEqual(
    normalizeTruthImages([
      { file: 'b.jpg', page: 2, role: 'page' },
      { file: 'a.jpg', page: 1, role: 'page' },
      { file: 'a-copy.jpg', page: 1, role: 'duplicate of a.jpg' },
      { file: 'c.jpg', page: 3 },
    ]),
    { files: ['a.jpg', 'b.jpg', 'c.jpg'] },
  );
  // Plain strings (the older format) keep their order; a single image needs no page.
  assert.deepEqual(normalizeTruthImages(['x.jpg', 'y.jpg']), { files: ['x.jpg', 'y.jpg'] });
  assert.deepEqual(normalizeTruthImages([{ file: 'solo.jpg' }]), { files: ['solo.jpg'] });
  assert.deepEqual(
    normalizeTruthImages([
      { file: 'x.jpg', page: 1 },
      { file: 'y.jpg', role: 'Duplicate' },
    ]),
    { files: ['x.jpg'] },
  );
  // 0-based pages work too.
  assert.deepEqual(
    normalizeTruthImages([
      { file: 'q.jpg', page: 1 },
      { file: 'p.jpg', page: 0 },
    ]),
    { files: ['p.jpg', 'q.jpg'] },
  );
});

test('truth images that cannot be ordered without guessing are an error, never realigned', () => {
  const err = (images) => normalizeTruthImages(images).error;
  // Several images, an object entry without a page (or a string mixed with objects).
  assert.equal(err([{ file: 'a.jpg', page: 1 }, { file: 'b.jpg' }]), 'missing_page');
  assert.equal(err(['a.jpg', { file: 'b.jpg', page: 2 }]), 'missing_page');
  // Malformed entries.
  assert.equal(err([null, { file: 'a.jpg' }]), 'malformed');
  assert.equal(err([7]), 'malformed');
  assert.equal(err([{ page: 1 }]), 'malformed');
  assert.equal(
    err([
      { file: 'a.jpg', page: 'two' },
      { file: 'b.jpg', page: 1 },
    ]),
    'malformed',
  );
  assert.equal(err([{ file: 'a.jpg', page: 1.5 }]), 'malformed');
  assert.equal(err(['']), 'malformed');
  assert.equal(err('nope'), 'malformed');
  // Sparse or duplicate page numbers.
  assert.equal(
    err([
      { file: 'a.jpg', page: 1 },
      { file: 'c.jpg', page: 3 },
    ]),
    'bad_pages',
  );
  assert.equal(
    err([
      { file: 'a.jpg', page: 1 },
      { file: 'b.jpg', page: 1 },
    ]),
    'bad_pages',
  );
  assert.equal(
    err([
      { file: 'a.jpg', page: 2 },
      { file: 'b.jpg', page: 3 },
    ]),
    'bad_pages',
  );
  // Nothing left after the duplicates.
  assert.equal(err([{ file: 'a.jpg', role: 'duplicate' }]), 'no_images');
});

test('an invoice whose images cannot be ordered is skipped and counted, not scored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-truth-bad-'));
  const inv = (images) =>
    JSON.stringify({ images, line_items_status: 'fully transcribed', line_items: [] });
  writeFileSync(join(dir, '1.json'), inv([{ file: 'a.jpg', page: 1 }, { file: 'b.jpg' }]));
  writeFileSync(
    join(dir, '2.json'),
    inv([
      { file: 'a.jpg', page: 1 },
      { file: 'c.jpg', page: 3 },
    ]),
  );
  writeFileSync(join(dir, '3.json'), inv([{ file: 'ok.jpg', page: 1 }]));
  const r = loadTruthDir(dir);
  assert.equal(r.invoices.length, 1);
  assert.equal(r.skipped.unscorable_images, 2);
});

test('an image path that leaves --images-root is rejected by the path guard', () => {
  const root = mkdtempSync(join(tmpdir(), 'ab-root-'));
  assert.equal(resolveImagePath(root, '../x'), null);
  assert.equal(resolveImagePath(root, 'a/../../x.jpg'), null);
  assert.equal(resolveImagePath(root, '/etc/passwd'), null);
  assert.equal(resolveImagePath(root, ''), null);
  assert.equal(resolveImagePath(root, '.'), null);
  assert.equal(resolveImagePath(root, 'sub/ok.jpg'), join(root, 'sub', 'ok.jpg'));
});

test('loading truth with object images: duplicates skipped, null-page lines on a single image go to page 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-truth-img-'));
  writeFileSync(
    join(dir, 'a.json'),
    JSON.stringify({
      images: [
        { file: 'one.jpg', page: 1, role: 'page' },
        { file: 'one-again.jpg', page: 1, role: 'duplicate-of-1' },
      ],
      line_items_status: 'fully transcribed',
      line_items: [
        { page: null, row_no: 2, description: 'SECOND' },
        { page: null, row_no: 1, description: 'FIRST' },
      ],
    }),
  );
  writeFileSync(
    join(dir, 'b.json'),
    JSON.stringify({
      images: [
        { file: 'p2.jpg', page: 2 },
        { file: 'p1.jpg', page: 1 },
      ],
      line_items_status: 'partly transcribed',
      line_items: [
        { page: 1, row_no: 1, description: 'ON P1' },
        { page: 2, row_no: 1, description: 'ON P2' },
      ],
    }),
  );
  const { invoices } = loadTruthDir(dir);
  assert.deepEqual(invoices[0].images, ['one.jpg']);
  const single = truthLinesByImage(invoices[0]);
  assert.equal(single.unscorable, 0);
  assert.deepEqual(
    single.by.get(0).map((l) => l.description),
    ['FIRST', 'SECOND'],
  );
  assert.deepEqual(invoices[1].images, ['p1.jpg', 'p2.jpg']);
  const two = truthLinesByImage(invoices[1]);
  assert.equal(two.by.get(0)[0].description, 'ON P1');
  assert.equal(two.by.get(1)[0].description, 'ON P2');
});

test('an arm whose pack column is empty on >90% of lines that have a pack is flagged', () => {
  const withPack = [
    T('ALPHAZOL 500MG CAPS', 5, 60000, { pack: 'btls' }),
    T('BETAMED SYRUP 100ML', 3, 24000, { pack: 'amps' }),
  ];
  const good = scorePage(
    withPack,
    withPack.map((t) => P(t.description, t.qty, t.amount, { packText: t.pack })),
    { full: true },
  );
  const lost = scorePage(
    withPack,
    withPack.map((t) => P(t.description, t.qty, t.amount, { packText: '' })),
    { full: true },
  );
  assert.deepEqual(good.packDropped, { e: 0, n: 2 });
  assert.deepEqual(lost.packDropped, { e: 2, n: 2 });
  const runs = [0, 1, 2].flatMap((invoice) => [
    { invoice, arm: 'A', repeat: 0, counts: callCounts({ page: good, status: 'ok' }) },
    { invoice, arm: 'B', repeat: 0, counts: callCounts({ page: lost, status: 'ok' }) },
  ]);
  const res = analyse(perInvoiceAverages(runs));
  assert.deepEqual(res.arms.A.warnings, []);
  assert.match(res.arms.B.warnings[0], /pack column empty on 100% of lines/);
  assert.equal(res.arms.B.vs_reference.verdict, 'FAIL');
});

test('truth dates as printed are read to ISO, day-first, 2-digit years as 20YY', () => {
  for (const [printed, iso] of [
    ['05-Mar-24', '2024-03-05'],
    ['5-MARCH-2024', '2024-03-05'],
    ['05-mar-2024', '2024-03-05'],
    ['05-03-2024', '2024-03-05'],
    ['5-03-2024', '2024-03-05'],
    ['05.03.2024', '2024-03-05'],
    ['5/3/24', '2024-03-05'],
    ['5 Sept 2024', '2024-09-05'],
    ['15 September 2024', '2024-09-15'],
    ['1st Dec 2026', '2026-12-01'],
    ['2024-03-05', '2024-03-05'],
    ['12-11-2026', '2026-11-12'],
    ['29-02-2024', '2024-02-29'],
  ]) {
    assert.equal(parseTruthDate(printed), iso, printed);
  }
});

test('truth dates that cannot be read are null, never guessed', () => {
  for (const bad of [
    '',
    null,
    undefined,
    'Mar 2024',
    '31-02-2024',
    '29-02-2023',
    '32-01-2024',
    '05-Foo-2024',
    '05-13-2024',
    '5-3',
    '05-03-20245',
    'yesterday',
    '05-03-202',
  ]) {
    assert.equal(parseTruthDate(bad), null, String(bad));
  }
});

test('an unreadable truth date leaves the date field unscored; a readable one is compared as ISO', () => {
  assert.equal(truthHeader({ invoice_date: 'sometime in March' }).invoice_date, undefined);
  const th = truthHeader({ invoice_date: '05-Mar-24' });
  assert.equal(th.invoice_date, '2024-03-05');
  assert.equal(pageHeaderStates(th, { invoiceDate: '2024-03-05' }).invoice_date, 'match');
  assert.equal(pageHeaderStates(th, { invoiceDate: '2024-05-03' }).invoice_date, 'mismatch');
  assert.deepEqual(headerCounts(truthHeader({ invoice_date: 'n/a' }), [{}]).invoice_date, {
    e: 0,
    n: 0,
  });
});

test('supplier: token containment, legal suffixes dropped, 80% of the shorter inside the longer', () => {
  // The truth often has a suffix or an address the model leaves out.
  assert.ok(supplierMatches('ABC Pharma Ltd, Plot 5 Kampala Road', 'ABC Pharma Limited'));
  assert.ok(supplierMatches('ABC Pharma (U) Ltd', 'ABC Pharma'));
  assert.ok(supplierMatches('abc pharma co. uganda', 'ABC PHARMA'));
  assert.ok(supplierMatches('ABC Pharma', 'ABC Pharma Company Ltd, P.O. Box 12'));
  // Different suppliers fail; so does a mostly-different name.
  assert.ok(!supplierMatches('XYZ Medics Ltd', 'ABC Pharma Ltd'));
  assert.ok(
    !supplierMatches('ABC Pharma Wholesale Distributors', 'ABC Surgical Wholesale Traders'),
  );
  // 4 of 5 shorter tokens inside = 80%: passes; 3 of 5: fails.
  assert.ok(supplierMatches('one two three four five', 'one two three four six seven'));
  assert.ok(!supplierMatches('one two three four five', 'one two three six seven'));
  // A name that is only suffixes still compares (on all its tokens); empty never matches.
  assert.ok(supplierMatches('Uganda Ltd', 'Uganda Ltd'));
  assert.ok(!supplierMatches('', 'ABC Pharma'));
});

test('supplier in the header states uses containment, not description similarity', () => {
  const th = truthHeader({ supplier: 'ABC Pharma Ltd, Plot 5 Kampala Road' });
  assert.equal(pageHeaderStates(th, { supplier: 'ABC Pharma Limited' }).supplier, 'match');
  assert.equal(pageHeaderStates(th, { supplier: 'Other Co' }).supplier, 'mismatch');
});

test('supplier: one shared word does not match a longer name (made-up names only)', () => {
  // "Medical" alone is inside many names: 1 of 4 shared is neither 2 tokens nor half.
  assert.ok(!supplierMatches('Medical', 'Zorbex Medical Supplies Kitoro'));
  assert.ok(!supplierMatches('Zorbex Medical Supplies Kitoro', 'Medical'));
  assert.ok(!supplierMatches('Supplies', 'Quillon Trading Supplies Co'));
  // Two shared tokens, or half of the longer, still match.
  assert.ok(supplierMatches('Zorbex Medical', 'Zorbex Medical Supplies Kitoro'));
  assert.ok(supplierMatches('Zorbex', 'Zorbex Kitoro'));
  // A one-word name against itself, or its own suffixed form, still matches.
  assert.ok(supplierMatches('Zorbex', 'Zorbex Ltd'));
  assert.ok(supplierMatches('Zorbex', 'ZORBEX'));
  assert.ok(!supplierMatches('Zorbex', 'Quillon'));
});

test('truth date issues: unparsed, implausible year, YY-MM-DD-looking (counts, not values)', () => {
  assert.deepEqual(truthDateIssues(''), { unparsed: false, year: false, yymmdd: false });
  assert.deepEqual(truthDateIssues('05-Mar-24'), { unparsed: false, year: false, yymmdd: false });
  assert.deepEqual(truthDateIssues('sometime in March'), {
    unparsed: true,
    year: false,
    yymmdd: false,
  });
  assert.equal(truthDateIssues('05-03-2009').year, true);
  assert.equal(truthDateIssues('05-03-2040').year, true);
  assert.equal(truthDateIssues('05-03-2015').year, false);
  // 26-12-04 is 26 Dec 2004 day-first (year out of range) but also 4 Dec 2026 year-first.
  assert.deepEqual(truthDateIssues('26-12-04'), { unparsed: false, year: true, yymmdd: true });
  // Year-first reading 2024-03-05 is a plausible date too.
  assert.equal(truthDateIssues('24-03-05').yymmdd, true);
  // 2013 is outside the plausible years, so a year-first reading is not suggested.
  assert.equal(truthDateIssues('13-12-30').yymmdd, false);
  // Four-digit years and named months never look year-first.
  assert.equal(truthDateIssues('05-Mar-24').yymmdd, false);
});

test('loading truth counts unscorable and suspicious dates and totals, without their values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-truth-hdr-'));
  const mk = (n, extra) =>
    writeFileSync(
      join(dir, `${n}.json`),
      JSON.stringify({
        images: ['a.jpg'],
        line_items_status: 'fully transcribed',
        line_items: [],
        ...extra,
      }),
    );
  mk(1, { invoice_date: '05-Mar-24', totals: { total: 100 } });
  mk(2, { invoice_date: 'unreadable scrawl', totals: { total: 'n/a' } });
  mk(3, { invoice_date: '05-03-2009' });
  mk(4, { invoice_date: '26-12-04' });
  mk(5, {});
  const r = loadTruthDir(dir);
  assert.equal(r.invoices.length, 5);
  assert.deepEqual(r.headerUnscorable, { invoice_date: 1, total: 1 });
  assert.deepEqual(r.headerWarnings, { date_year_out_of_range: 2, date_yymmdd_like: 1 });
  assert.ok(!JSON.stringify(r.headerUnscorable).includes('scrawl'));
});

test('Damerau-Levenshtein: insert, delete, substitute and a swap of neighbours are 1 each', () => {
  assert.equal(damerauLevenshtein('pharmacy', 'pharmacy'), 0);
  assert.equal(damerauLevenshtein('phamracy', 'pharmacy'), 1); // swap
  assert.equal(damerauLevenshtein('pharmcy', 'pharmacy'), 1); // delete
  assert.equal(damerauLevenshtein('pharmmacy', 'pharmacy'), 1); // insert
  assert.equal(damerauLevenshtein('pharnacy', 'pharmacy'), 1); // substitute
  assert.equal(damerauLevenshtein('', 'abc'), 3);
  assert.equal(damerauLevenshtein('zorbex', 'quillon'), 7);
});

test('supplier tokens: 1 edit, or 2 when both are at least 7 characters long', () => {
  assert.ok(supplierTokensMatch('pharmacy', 'phamracy')); // 1 (swap)
  assert.ok(supplierTokensMatch('zorbex', 'zorbxx')); // 1 (substitute)
  // Two edits are too many for a short token ...
  assert.equal(damerauLevenshtein('kitoro', 'kitaru'), 2);
  assert.ok(!supplierTokensMatch('kitoro', 'kitaru'));
  // ... but allowed when both tokens have 7 or more characters.
  assert.equal(damerauLevenshtein('wholesalers', 'wholesalxxs'), 2);
  assert.ok(supplierTokensMatch('wholesalers', 'wholesalxxs'));
  assert.ok(supplierTokensMatch('distributor', 'distrubutor')); // 1
  // One short token keeps the strict limit.
  assert.equal(damerauLevenshtein('zorbexx', 'zorbxxx'), 1);
  assert.equal(damerauLevenshtein('zorbexx', 'zxrbxxx'), 2);
  assert.ok(!supplierTokensMatch('zorbexx', 'zxrb'));
  assert.ok(!supplierTokensMatch('distributor', 'distillery'));
  assert.ok(!supplierTokensMatch('zorbex', 'quillon'));
});

test('supplier: a misprint copied from the invoice still matches the corrected truth (made-up names)', () => {
  assert.ok(supplierMatches('Zorbex Pharmacy', 'Zorbex Phamracy'));
  assert.ok(supplierMatches('Zorbex Pharmacy Ltd, Plot 9 Kitoro Road', 'ZORBEX PHAMRACY LIMITED'));
  assert.ok(supplierMatches('Zorbex Wholesale Distributors', 'Zorbex Wholesale Distrubutors'));
  // Different names stay different.
  assert.ok(!supplierMatches('Zorbex', 'Quillon'));
  assert.ok(!supplierMatches('Zorbex Pharmacy', 'Quillon Pharmacy'));
  // The earlier rules still hold: one shared word does not match a longer name.
  assert.ok(!supplierMatches('Medical', 'Zorbex Medical Supplies Kitoro'));
  assert.ok(!supplierMatches('Zorbex Pharmacy', 'Zorbex Supplies Kitoro Quillon'));
  // A token of the longer name is not matched twice.
  assert.ok(!supplierMatches('Zorbex Zorbes Quillon', 'Zorbex Medical Supplies Kitoro'));
});

test('supplier tokens shorter than 4 characters must match exactly', () => {
  assert.equal(damerauLevenshtein('abc', 'abd'), 1);
  assert.ok(!supplierTokensMatch('abc', 'abd'));
  assert.ok(!supplierTokensMatch('abc', 'abcd')); // one edit, but one side is short
  assert.ok(supplierTokensMatch('abc', 'abc'));
  // From 4 characters the one-edit tolerance applies again.
  assert.ok(supplierTokensMatch('abcd', 'abce'));
  // So a short name differing by a letter is a different supplier (made-up).
  assert.ok(!supplierMatches('Zob Pharmacy', 'Zod Pharmacy'));
  assert.ok(supplierMatches('Zorbex Pharmacy', 'Zorbex Phamracy'));
});
