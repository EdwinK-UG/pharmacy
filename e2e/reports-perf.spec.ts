import { expect, test } from '@playwright/test';

/**
 * Report and chart performance on the 20,000-product, 2-year demo pharmacy, inside the browser's own
 * SQLite-WASM database (the production path), unthrottled and with Chromium's 4x CPU throttle
 * on the page's main thread (HANDOFF §4 rule 9). The throttle does NOT slow the SQLite worker, so the
 * "4x" column is a lower bound; see e2e/performance.spec.ts and RUNBOOK §11.
 *
 * Building 20,000 products and ~44,000 sales through the real command path takes minutes, so this
 * is opt-in: `DAWA_REPORTS_PERF=1 pnpm test:e2e e2e/reports-perf.spec.ts`. The figures it prints
 * are the ones quoted in ADR-012. The plain CI run skips it; M14's performance CI will pick it up.
 */
test.skip(process.env['DAWA_REPORTS_PERF'] !== '1', 'opt-in: set DAWA_REPORTS_PERF=1');

interface BenchRow {
  name: string;
  rows: number;
  firstMs: number;
  medianMs: number;
  maxMs: number;
}

declare global {
  interface Window {
    __DAWA_SPIKES__?: {
      prepareReportsBench: (o: { products: number; days: number; salesPerDay: number }) => Promise<{
        products: number;
        sales: number;
        totalOps: number;
        generateMs: number;
        indexMs: number;
      }>;
      runReportsBench: (rounds?: number) => Promise<BenchRow[]>;
    };
  }
}

test('M13 reports stay fast on the 20k-product / 2-year database, also at 4x CPU throttle', async ({
  page,
  context,
}) => {
  test.setTimeout(30 * 60_000);
  const products = Number(process.env['DAWA_REPORTS_PERF_PRODUCTS'] ?? 20_000);
  const salesPerDay = Number(process.env['DAWA_REPORTS_PERF_SALES_PER_DAY'] ?? 60);
  await page.goto('/?spike=1');
  await page.waitForFunction(() => Boolean(window.__DAWA_SPIKES__), undefined, { timeout: 60_000 });

  const prepared = await page.evaluate(
    ([p, s]) => {
      if (!window.__DAWA_SPIKES__) throw new Error('spike harness missing');
      return window.__DAWA_SPIKES__.prepareReportsBench({ products: p, days: 730, salesPerDay: s });
    },
    [products, salesPerDay] as const,
  );
  console.log('[REPORTS_PERF_DATA]', JSON.stringify(prepared));
  expect(prepared.products).toBe(products);

  const run = () =>
    page.evaluate(() => {
      if (!window.__DAWA_SPIKES__) throw new Error('spike harness missing');
      return window.__DAWA_SPIKES__.runReportsBench(3);
    });

  const unthrottled = await run();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const throttled = await run();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });

  console.log('[REPORTS_PERF_UNTHROTTLED]', JSON.stringify(unthrottled));
  console.log('[REPORTS_PERF_THROTTLED_4X]', JSON.stringify(throttled));

  // A report is a screen the owner opens, not a keystroke: budget is "a few seconds" on the pilot PC.
  for (const r of throttled) {
    expect(r.medianMs, `${r.name} at 4x throttle`).toBeLessThan(5_000);
  }
  const chartLimits = [
    ['Chart: Net sales trend (2 years)', 90],
    ['Chart: Completed transactions (90 days)', 90],
    ['Chart: Top products by net sales (2 years)', 10],
    ['Chart: Batches nearing expiry (24 months)', 26],
    ['Chart: Receivables by age', 5],
  ] as const;
  for (const [name, limit] of chartLimits) {
    const result = throttled.find((row) => row.name === name);
    expect(result, name).toBeDefined();
    expect(result?.rows, name).toBeLessThanOrEqual(limit);
  }
});
