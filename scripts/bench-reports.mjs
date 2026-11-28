#!/usr/bin/env node
/**
 * M13 report timings on a demo database (native SQLite, no CPU throttle).
 *
 *   node scripts/generate-demo-db.mjs tmp/dawa-demo-20k.sqlite3 --products 20000 --days 730 --sales-per-day 60
 *   node scripts/bench-reports.mjs tmp/dawa-demo-20k.sqlite3
 *
 * Prints the median of 5 runs per report. The throttled, in-browser (SQLite-WASM) figures come from
 * `e2e/reports-perf.spec.ts`; see ADR-012.
 */
import {
  dayCloseReport,
  expiryLossesReport,
  expiryRiskReport,
  moversReport,
  receivablesAgeingReport,
  salesReport,
  stockValuationReport,
  supplierPriceReport,
} from '../packages/core/dist/index.js';
import { createDawaDb, runLedgerMigrations } from '../packages/db/dist/index.js';
import { NodeSqliteExecutor } from '../packages/db/dist/node-executor.js';

const path = process.argv[2] ?? 'tmp/dawa-demo-20k.sqlite3';
const END = '2026-11-27';
// The benchmark ledger ends on END, so "today" for the as-at rule is END.
const NOW = Date.UTC(2026, 10, 27, 9, 0);
const TWO_YEARS = { fromDay: '2024-11-28', toDay: END };

const db = createDawaDb(new NodeSqliteExecutor(path));
try {
  const t0 = performance.now();
  await runLedgerMigrations(db); // creates the M13 indexes on a pre-M13 database
  console.log(
    `migrations (incl. M13 indexes on an existing database): ${Math.round(performance.now() - t0)} ms`,
  );

  const cases = [
    ['Day close (a busy day)', () => dayCloseReport(db, { day: END })],
    ['Sales by day (2 years)', () => salesReport(db, { ...TWO_YEARS, groupBy: 'day' })],
    ['Sales by product (2 years)', () => salesReport(db, { ...TWO_YEARS, groupBy: 'product' })],
    ['Sales by category (2 years)', () => salesReport(db, { ...TWO_YEARS, groupBy: 'category' })],
    ['Sales by staff (2 years)', () => salesReport(db, { ...TWO_YEARS, groupBy: 'staff' })],
    ['Sales by channel (2 years)', () => salesReport(db, { ...TWO_YEARS, groupBy: 'channel' })],
    [
      'Stock valuation by category',
      () => stockValuationReport(db, { asOfDay: END, nowMs: NOW, groupBy: 'category' }),
    ],
    [
      'Stock valuation by product',
      () => stockValuationReport(db, { asOfDay: END, nowMs: NOW, groupBy: 'product' }),
    ],
    ['Expiry value at risk', () => expiryRiskReport(db, { asOfDay: END, nowMs: NOW })],
    ['Receivables ageing', () => receivablesAgeingReport(db, { asOfDay: END, nowMs: NOW })],
    [
      'Movers and dead stock (90 days)',
      () => moversReport(db, { fromDay: '2026-08-30', toDay: END }),
    ],
    [
      'Supplier prices (12 months)',
      () => supplierPriceReport(db, { fromDay: '2025-11-28', toDay: END }),
    ],
    ['Expiry losses (2 years)', () => expiryLossesReport(db, TWO_YEARS)],
  ];
  console.log('report'.padEnd(36), 'median ms'.padStart(10), 'max ms'.padStart(8));
  for (const [name, run] of cases) {
    const times = [];
    for (let i = 0; i < 5; i += 1) {
      const t = performance.now();
      await run();
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    console.log(
      name.padEnd(36),
      String(Math.round(times[2])).padStart(10),
      String(Math.round(times[4])).padStart(8),
    );
  }
} finally {
  await db.destroy();
}
