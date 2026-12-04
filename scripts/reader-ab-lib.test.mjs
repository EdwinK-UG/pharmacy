import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  alignLines,
  analyse,
  bootstrapDiff,
  callCost,
  callCounts,
  descSimilarity,
  loadTruthDir,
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

test('truth pages: 1-based by default, 0-based when a 0 occurs; out of range ignored', () => {
  const inv = { images: ['a', 'b'], line_items: [{ page: 1 }, { page: 2 }, { page: 9 }] };
  assert.deepEqual([...truthLinesByImage(inv).keys()], [0, 1]);
  const zero = { images: ['a', 'b'], line_items: [{ page: 0 }, { page: 1 }] };
  assert.deepEqual([...truthLinesByImage(zero).keys()], [0, 1]);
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
  const mk = () => ({ e: 0, n: 0 });
  const c = Object.fromEntries(
    [
      'description',
      'qty',
      'free_qty',
      'batch',
      'batch_lenient',
      'expiry',
      'unit_price',
      'amount',
    ].map((f) => [f, mk()]),
  );
  c.qty = { e: errs, n: cells };
  return {
    cells: c,
    missed,
    truthLines,
    extra: 0,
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
