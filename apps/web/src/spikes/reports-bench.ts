import { generateDemoCatalogueAndSales } from '@dawa/core';
import {
  createDawaDb,
  runLedgerMigrations,
  SqliteWasmWorkerExecutor,
  type LedgerDatabase,
} from '@dawa/db';
import { defaultParams, runReport, type ReportDb } from '../reports/runner.js';
import { runReportChart } from '../reports/chart-runner.js';
import type { ReportKind } from '../reports/model.js';

/**
 * M13 report performance harness (E2E/spike builds only). It builds the demo pharmacy inside the
 * browser's own SQLite-WASM database, then times report and chart queries against it.
 * The Playwright spec runs the timing twice: unthrottled and under Chromium's 4x CPU
 * throttle (the §4.1 reference condition for the 4 GB pilot PC).
 */
let benchDb: ReportDb | null = null;

export interface BenchPrepareOptions {
  products: number;
  days: number;
  salesPerDay: number;
  dbName?: string;
}

export interface BenchPrepareResult {
  products: number;
  sales: number;
  totalOps: number;
  generateMs: number;
  indexMs: number;
}

export async function prepareReportsBench(opts: BenchPrepareOptions): Promise<BenchPrepareResult> {
  const worker = new Worker(new URL('../db/sqlite.worker.ts', import.meta.url), { type: 'module' });
  const executor = new SqliteWasmWorkerExecutor(worker, { terminateOnClose: true });
  await executor.open(opts.dbName ?? '/dawa-reports-bench.sqlite3');
  const db = createDawaDb<LedgerDatabase>(executor);
  const t0 = performance.now();
  await runLedgerMigrations(db);
  const summary = await generateDemoCatalogueAndSales(db, {
    productCount: opts.products,
    daysOfSales: opts.days,
    salesPerDay: opts.salesPerDay,
  });
  const generateMs = performance.now() - t0;
  // Re-running the migrations on a populated database is what an upgrade does: it must stay cheap.
  const t1 = performance.now();
  await runLedgerMigrations(db);
  const indexMs = performance.now() - t1;
  benchDb = db;
  return {
    products: summary.products,
    sales: summary.sales,
    totalOps: summary.totalOps,
    generateMs: Math.round(generateMs),
    indexMs: Math.round(indexMs),
  };
}

export interface BenchRow {
  name: string;
  rows: number;
  firstMs: number;
  medianMs: number;
  maxMs: number;
}

/** The demo data ends 2026-11-27, so the worst-case windows are anchored there (not on today). */
const END = '2026-11-27';
/** The benchmark ledger ends on END, so "today" for the as-at rule is END. */
const BENCH_NOW = Date.UTC(2026, 10, 27, 9, 0);
const CASES: ({
  name: string;
  patch: Partial<ReturnType<typeof defaultParams>>;
} & ({ kind: ReportKind } | { metric: Parameters<typeof runReportChart>[1] }))[] = [
  { name: 'Day close (a busy day)', kind: 'day-close', patch: { day: END } },
  {
    name: 'Sales by day (2 years)',
    kind: 'sales',
    patch: { fromDay: '2024-11-28', toDay: END, salesGroupBy: 'day' },
  },
  {
    name: 'Sales by product (2 years)',
    kind: 'sales',
    patch: { fromDay: '2024-11-28', toDay: END, salesGroupBy: 'product' },
  },
  {
    name: 'Sales by category (2 years)',
    kind: 'sales',
    patch: { fromDay: '2024-11-28', toDay: END, salesGroupBy: 'category' },
  },
  {
    name: 'Sales by staff (2 years)',
    kind: 'sales',
    patch: { fromDay: '2024-11-28', toDay: END, salesGroupBy: 'staff' },
  },
  {
    name: 'Sales by channel (2 years)',
    kind: 'sales',
    patch: { fromDay: '2024-11-28', toDay: END, salesGroupBy: 'channel' },
  },
  {
    name: 'Stock valuation by category',
    kind: 'stock-valuation',
    patch: { day: END, valuationGroupBy: 'category' },
  },
  {
    name: 'Stock valuation by product',
    kind: 'stock-valuation',
    patch: { day: END, valuationGroupBy: 'product' },
  },
  { name: 'Expiry value at risk', kind: 'expiry-risk', patch: { day: END, horizonMonths: 12 } },
  { name: 'Receivables ageing', kind: 'receivables', patch: { day: END } },
  {
    name: 'Movers and dead stock (90 days)',
    kind: 'movers',
    patch: { fromDay: '2026-08-30', toDay: END },
  },
  {
    name: 'Supplier prices (12 months)',
    kind: 'supplier-prices',
    patch: { fromDay: '2025-11-28', toDay: END },
  },
  {
    name: 'Expiry losses (2 years)',
    kind: 'expiry-losses',
    patch: { fromDay: '2024-11-28', toDay: END },
  },
  {
    name: 'Chart: Net sales trend (2 years)',
    metric: 'net-sales',
    patch: { fromDay: '2024-11-27', toDay: '2026-11-26' },
  },
  {
    name: 'Chart: Completed transactions (90 days)',
    metric: 'completed-transactions',
    patch: { fromDay: '2026-08-29', toDay: '2026-11-26' },
  },
  {
    name: 'Chart: Top products by net sales (2 years)',
    metric: 'top-products',
    patch: { fromDay: '2024-11-28', toDay: END },
  },
  {
    name: 'Chart: Batches nearing expiry (24 months)',
    metric: 'expiry-batches',
    patch: { day: END, horizonMonths: 24 },
  },
  {
    name: 'Chart: Receivables by age',
    metric: 'receivables-ageing',
    patch: { day: END },
  },
];

export async function runReportsBench(rounds = 3): Promise<BenchRow[]> {
  if (!benchDb) throw new Error('Call prepareReportsBench first');
  const out: BenchRow[] = [];
  for (const c of CASES) {
    const params = { ...defaultParams(END), ...c.patch };
    const times: number[] = [];
    let rows = 0;
    for (let i = 0; i < rounds; i += 1) {
      const t0 = performance.now();
      if ('metric' in c) {
        const chart = await runReportChart(benchDb, c.metric, params, null, BENCH_NOW);
        rows = chart.points.length;
      } else {
        const report = await runReport(benchDb, c.kind, params, null, BENCH_NOW);
        rows = report.doc.tables.reduce((count, table) => count + table.rows.length, 0);
      }
      times.push(performance.now() - t0);
    }
    const sorted = [...times].sort((a, b) => a - b);
    out.push({
      name: c.name,
      rows,
      firstMs: Math.round(times[0] ?? 0),
      medianMs: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0),
      maxMs: Math.round(sorted[sorted.length - 1] ?? 0),
    });
  }
  return out;
}
