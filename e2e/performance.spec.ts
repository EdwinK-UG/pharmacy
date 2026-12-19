import { expect, test, type Page } from '@playwright/test';
import { openApp, openShiftOnPos, signInOwner, waitForSearchReady } from './auth-helpers.js';
import { scanLikeAScanner } from './scanner-helpers.js';

/**
 * PLAN §4.1 performance budgets, measured in the REAL POS screen on the reference pharmacy
 * (20,000 products with stock + 2 years of sales, in the app's own SQLite-WASM database), with
 * Chromium's 4x CPU throttle (M14, HANDOFF §4 rule 9).
 *
 * WHAT THE THROTTLE DOES AND DOES NOT DO. CDP `Emulation.setCPUThrottlingRate` slows the page's
 * MAIN THREAD only. The SQLite-WASM worker and the search-index worker run at full speed. So the
 * "4x" figures are a LOWER bound for a PC that is really 4x slower, and this spec says so in its
 * numbers: besides the throttled figures it computes, for every budget, the UNIFORM-4x UPPER BOUND
 * (4 x the unthrottled figure, as if the workers were slowed too).
 *   - search p95 and scan-to-line are ASSERTED at the uniform-4x upper bound (they pass with room);
 *   - the 3-item sale and the cold start are ASSERTED at the main-thread throttle only, and their
 *     uniform-4x bound is printed and flagged: cold start is NOT proven for the 4 GB PC by CI.
 * The only proof is the measurement on the real PC (docs/pilot/RUNBOOK.md §11, a go/no-go).
 *
 * Budgets (PLAN §4.1):
 *  - keystroke to search results rendered      < 50 ms at p95
 *  - scan to line added                        < 100 ms
 *  - 3-item cash sale, first key to receipt    < 10 s, at most 12 keystrokes/scans, zero mouse
 *  - receipt to ready for the next scan        < 2 s (the next customer's first pack is scanned
 *                                              as soon as the receipt is on its way)
 *  - cold start to ready-to-sell               < 4 s (PWA)
 *
 * Seeding 20,000 products takes a few minutes, so this is its own CI job (.github/workflows/perf.yml),
 * not part of the quick suite: `DAWA_PERF=1 pnpm test:e2e e2e/performance.spec.ts`.
 * The numbers it prints are the ones quoted in docs/checkpoints/PHASE1_FINAL.md.
 */
test.skip(process.env['DAWA_PERF'] !== '1', 'opt-in: set DAWA_PERF=1');

declare global {
  interface Window {
    __DAWA_TEST_SEED_20K__?: (o: {
      products: number;
      days: number;
      salesPerDay: number;
      soldOutBatches?: number;
    }) => Promise<{ name: string; barcode: string }[]>;
    __DAWA_TEST_SYNC_REPLAY__?: () => Promise<{
      ops: number;
      ms: number;
      fullMs: number;
      checkpointMs: number;
      editsAfter: number;
      editsOffMs: number;
      editsMs: number;
      fromCheckpointMs: number;
    }>;
    __DAWA_TEST_SALE_LATENCY__?: (n: number) => Promise<{
      sales: number;
      offP50Ms: number;
      onP50Ms: number;
      offP95Ms: number;
      onP95Ms: number;
    }>;
    __perfSearch?: (terms: string[]) => Promise<number[]>;
    __perfArmScan?: (until?: 'line' | 'qty') => void;
    __perfArmLines?: (n: number) => void;
    __perfLines?: () => Promise<{ at: number[]; rescan: boolean }>;
    __DAWA_TEST_POS_STORE__?: {
      fullLoads: () => number;
      remoteChange: (change: {
        opTypes: string[];
        productIds: string[];
        batchIds: string[];
      }) => void;
      productIdOfBarcode: (code: string) => string | null;
    };
    __perfScanResult?: () => Promise<ScanTiming>;
  }
}

/** One scan, timed inside the page (see `__perfArmScan`). */
interface ScanTiming {
  ok: boolean;
  /** First key's hardware time to the new cart line on screen (a repeat scan: its new total). */
  fromFirstKeyMs: number;
  /** The Enter key's hardware time to the new cart line on screen. */
  fromEnterMs: number;
  /** Largest gap between two keys of the scan, by hardware time (a USB scanner: a few ms). */
  maxKeyGapMs: number;
  /** What the till said when no line came (a refused or truncated scan). */
  alert: string | null;
}

/** PERF1: cold-start budgets in CI (PLAN §4.1). */
const COLD_SIGN_IN_BUDGET_MS = 1_800;
const COLD_READY_BUDGET_MS = 4_000;
const THROTTLE = Number(process.env['DAWA_PERF_THROTTLE'] ?? 4);
const PRODUCTS = Number(process.env['DAWA_PERF_PRODUCTS'] ?? 20_000);
/**
 * Older deliveries per product, long sold out: a pharmacy trading for years holds them, and the
 * till must not read them at start (review R3 T2, R3-P6).
 */
const SOLD_OUT_BATCHES = Number(process.env['DAWA_PERF_SOLD_OUT_BATCHES'] ?? 2);

const p95 = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)] ?? NaN;
};
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? NaN;
};

/** Installs the in-page timers (they run inside the app, so Playwright round trips are not counted). */
async function installTimers(page: Page): Promise<void> {
  await page.evaluate(() => {
    const input = (): HTMLInputElement => {
      const el = document.querySelector<HTMLInputElement>('[data-testid="pos-search-input"]');
      if (!el) throw new Error('search input missing');
      return el;
    };
    const setValue = (el: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const nextChange = (selector: string, timeoutMs: number): Promise<boolean> =>
      new Promise((resolve) => {
        const target = document.querySelector(selector);
        if (!target) return resolve(false);
        const obs = new MutationObserver(() => {
          obs.disconnect();
          resolve(true);
        });
        obs.observe(target, { childList: true, subtree: true, characterData: true });
        setTimeout(() => {
          obs.disconnect();
          resolve(false);
        }, timeoutMs);
      });
    const idle = () => new Promise((r) => setTimeout(r, 60));

    // keystroke -> results rendered: clear the box, then put the term in and wait for the list to change
    window.__perfSearch = async (terms) => {
      const out: number[] = [];
      for (const term of terms) {
        const el = input();
        el.focus();
        setValue(el, '');
        await idle();
        const changed = nextChange('[data-testid="pos-search-results"]', 2_000);
        const t0 = performance.now();
        setValue(el, term);
        const ok = await changed;
        const t1 = performance.now();
        if (!ok) throw new Error(`search for "${term}" rendered nothing within 2 s`);
        out.push(t1 - t0);
        await idle();
      }
      return out;
    };

    // scan -> line added (R3 T1: per key, as a USB scanner types). Armed before the keys are sent:
    // the hardware time of the first key and of Enter, the gaps between keys, and the moment the
    // cart has one more line. A scan the till refuses (or reads short) has no new line: its alert.
    // The keydown listener stays until the result is read: the till adds the line in the Enter's
    // own dispatch (microtasks run between listeners), before this listener's turn on that key.
    // `until: 'qty'` times a repeat scan of a product already in the cart: it adds to that line
    // (no new line), so the moment is the cart's new total, with the same number of lines.
    let pending: Promise<ScanTiming> | null = null;
    window.__perfArmScan = (until = 'line') => {
      const rows = () => document.querySelectorAll('[data-testid="pos-cart-lines"] > li').length;
      const total = () => document.querySelector('[data-testid="cart-total"]')?.textContent ?? '';
      const before = rows();
      const totalBefore = total();
      const done = () =>
        until === 'line' ? rows() > before : rows() === before && total() !== totalBefore;
      const stamps: number[] = [];
      let enterAt = NaN;
      const onKey = (e: KeyboardEvent) => {
        stamps.push(e.timeStamp);
        if (e.key === 'Enter') enterAt = e.timeStamp;
      };
      window.addEventListener('keydown', onKey, true);
      const lineAt = new Promise<number | null>((resolve) => {
        const obs = new MutationObserver(() => {
          if (done()) {
            obs.disconnect();
            clearTimeout(timer);
            resolve(performance.now());
          }
        });
        obs.observe(document.body, { childList: true, subtree: true, characterData: true });
        const timer = setTimeout(() => {
          obs.disconnect();
          resolve(null);
        }, 3_000);
      });
      pending = lineAt.then(async (t1) => {
        await idle();
        window.removeEventListener('keydown', onKey, true);
        const gaps = stamps.slice(1).map((t, i) => t - (stamps[i] ?? t));
        return {
          ok: t1 !== null,
          fromFirstKeyMs: t1 === null ? NaN : t1 - (stamps[0] ?? t1),
          fromEnterMs: t1 === null ? NaN : t1 - enterAt,
          maxKeyGapMs: gaps.length ? Math.max(...gaps) : 0,
          alert:
            t1 === null
              ? (document.querySelector('[data-testid="pos-safety-alert"]')?.textContent ?? null)
              : null,
        };
      });
    };
    // R3-M4: the moments the cart gains each of the next `n` lines, from the moment armed.
    let linesPending: Promise<{ at: number[]; rescan: boolean }> | null = null;
    window.__perfArmLines = (n) => {
      const rows = () => document.querySelectorAll('[data-testid="pos-cart-lines"] > li').length;
      const before = rows();
      const t0 = performance.now();
      const at: number[] = [];
      linesPending = new Promise((resolve) => {
        const finish = () => {
          obs.disconnect();
          clearTimeout(timer);
          resolve({
            at,
            rescan: document.querySelector('[data-testid="pos-rescan-reminder"]') !== null,
          });
        };
        const obs = new MutationObserver(() => {
          while (rows() - before > at.length) at.push(performance.now() - t0);
          if (at.length >= n) finish();
        });
        obs.observe(document.body, { childList: true, subtree: true });
        const timer = setTimeout(finish, 6_000);
      });
    };
    window.__perfLines = async () => {
      if (!linesPending) throw new Error('lines not armed');
      const r = await linesPending;
      linesPending = null;
      await idle();
      return r;
    };
    window.__perfScanResult = async () => {
      if (!pending) throw new Error('scan not armed');
      const r = await pending;
      pending = null;
      return r;
    };
  });
}

test('PLAN §4.1 budgets on the 20k-product / 2-year pharmacy (main thread throttled 4x, workers bounded)', async ({
  page,
  context,
}) => {
  test.setTimeout(40 * 60_000);
  // every wait inside must fail fast rather than sit until the test timeout
  page.setDefaultTimeout(60_000);
  // UI1: `DAWA_PERF_EFFECTS=full|reduced` pins the "Reduce effects" setting, so the budgets can be
  // measured with the glass look on (the worst case) and in performance mode. Unset = automatic.
  const effects = process.env['DAWA_PERF_EFFECTS'];
  if (effects === 'full' || effects === 'reduced') {
    await page.addInitScript((e) => {
      localStorage.setItem(
        'dawa.appearance.v1',
        JSON.stringify({ theme: 'system', effects: e === 'full' ? 'off' : 'on' }),
      );
    }, effects);
  }
  await openApp(page);

  // ---- the reference pharmacy ------------------------------------------------------------
  const t0 = Date.now();
  const probes = await page.evaluate(
    ({ n, soldOut }) => {
      if (!window.__DAWA_TEST_SEED_20K__) throw new Error('perf seed hook missing');
      return window.__DAWA_TEST_SEED_20K__({
        products: n,
        days: 730,
        salesPerDay: 5,
        soldOutBatches: soldOut,
      });
    },
    { n: PRODUCTS, soldOut: SOLD_OUT_BATCHES },
  );
  const seedMs = Date.now() - t0;
  console.log(
    '[PERF_SEED]',
    JSON.stringify({
      products: PRODUCTS,
      soldOutBatches: SOLD_OUT_BATCHES,
      seedMs,
      probes: probes.length,
    }),
  );
  expect(probes.length).toBeGreaterThanOrEqual(40);

  // Sync (ADR-025, SY4): a late op from another device that does not commute replays every
  // projection in one write transaction. Measured first (before any budget can fail) and printed,
  // not asserted: the pilot PC and phone measurements are the go/no-go (RUNBOOK §16).
  const replay = await page.evaluate(async () => {
    if (!window.__DAWA_TEST_SYNC_REPLAY__) throw new Error('sync replay hook missing');
    return window.__DAWA_TEST_SYNC_REPLAY__();
  });
  console.log('[PERF_SYNC_REPLAY]', JSON.stringify(replay));

  const cdp = await context.newCDPSession(page);
  const results: Record<string, unknown> = { throttle: THROTTLE, products: PRODUCTS };
  results['syncReplayX1'] = replay;

  // ---- 3-item cash sale: keyboard and scanner only, no mouse -----------------------------
  // (a scan is one event; F9 pays the exact cash)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
  await page.goto('/');
  await signInOwner(page);
  const search = page.getByTestId('pos-search-input');
  await waitForSearchReady(page, probes[0]?.name.slice(0, 4) ?? 'pcm');
  await openShiftOnPos(page); // a sale needs an open shift (final review A, item 6)
  await search.focus();
  const events = [...probes.slice(20, 23).map((p) => p.barcode), 'F9'];
  expect(events.length).toBeLessThanOrEqual(12);
  const sale0 = Date.now();
  for (const code of events.slice(0, 3)) {
    await search.fill(code);
    await page.keyboard.press('Enter');
  }
  await expect(page.getByTestId('pos-cart-lines').locator('li')).toHaveCount(3);
  await page.keyboard.press('F9');
  await expect(page.getByTestId('print-status')).toContainText('Receipt', { timeout: 10_000 });
  const saleMs = Date.now() - sale0;
  results['saleMs'] = saleMs;
  results['saleKeystrokesOrScans'] = events.length;
  console.log(
    '[PERF_SALE_X' + String(THROTTLE) + ']',
    JSON.stringify({ saleMs, events: events.length }),
  );
  expect(saleMs, '3-item sale (budget 10 s)').toBeLessThan(10_000);

  // ---- the sale path's cost of the sync checkpoint journal (ADR-025 §7, SY4 review SHOULD 4) ----
  // Dispatch time of a 3-line cash sale in this browser's SQLite, journal off vs on, alternating
  // blocks, unthrottled. Printed, and bounded loosely: the till's budget is the whole sale above.
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const saleLatency = await page.evaluate(async () => {
    if (!window.__DAWA_TEST_SALE_LATENCY__) throw new Error('sale latency hook missing');
    return window.__DAWA_TEST_SALE_LATENCY__(100);
  });
  console.log('[PERF_SALE_JOURNAL_X1]', JSON.stringify(saleLatency));
  results['saleJournalX1'] = saleLatency;
  expect(saleLatency.onP95Ms, 'sale dispatch p95 with the journal on').toBeLessThan(500);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });

  // ---- receipt -> ready for the next scan ----------------------------------------------------
  // The counter's rhythm: the receipt prints and the next customer's first pack is scanned at once.
  // The screen must not wait for the stock refresh of the sale just made (after-sale reload is
  // incremental and in the background, final review B item 3). The box is already focused again.
  const receiptAt = Date.now();
  await search.fill(probes[23]?.barcode ?? '');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('pos-cart-lines').locator('li')).toHaveCount(1);
  const nextScanMs = Date.now() - receiptAt;
  results['receiptToNextScanMs'] = nextScanMs;
  console.log('[PERF_NEXT_SCAN_X' + String(THROTTLE) + ']', JSON.stringify({ nextScanMs }));
  expect(
    nextScanMs,
    'receipt to the next scan on screen (budget 2 s), main thread throttled',
  ).toBeLessThan(2_000);

  // Numbers are taken twice, unthrottled and at THROTTLE x; the BUDGETS are asserted at THROTTLE x.
  // Each pass scans products that are NOT in the cart yet. The second pass starts with the cart the
  // first one left (restored at sign-in), so its size still counts; but another scan of a product
  // already in the cart adds to that line (review of #189) and makes no new line, which is what the
  // scan-to-line timer waits for. So the passes use different products. (`probes` 20-23 are the
  // sale and the next scan above.)
  const range = (from: number, to: number) => probes.slice(from, to + 1).map((p) => p.barcode);
  const passes = [
    { scans: range(0, 11), remoteSale: range(30, 32), behind: range(33, 34) },
    {
      scans: [...range(12, 19), ...range(24, 27)],
      remoteSale: range(35, 37),
      behind: range(38, 39),
    },
  ];
  for (const [pass, rate] of [1, THROTTLE].entries()) {
    const codes = passes[pass];
    if (!codes) throw new Error('no products for this pass');
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    await page.goto('/');
    await signInOwner(page);
    await page.getByTestId('pos-search-input').waitFor();
    // The index of 20,000 products is built once after start-up (that wait is part of the cold-start
    // budget, measured below). The keystroke budget is about the warm index, so wait for it here.
    const warm0 = Date.now();
    await waitForSearchReady(page, probes[0]?.name.slice(0, 4) ?? 'pcm');
    results[`indexReadyAfterSignInX${String(rate)}Ms`] = Date.now() - warm0;
    await installTimers(page);

    // search: words a counter assistant types (names, a typo, a strength, short aliases)
    const words = probes.map((p) => p.name.toLowerCase());
    const terms = [
      'pcm',
      'amox',
      'coart',
      'flagyl',
      'amox 500',
      'parcetamol',
      ...words.slice(0, 24).map((w) => w.slice(0, Math.max(3, Math.min(6, w.length)))),
    ];
    // first call warms the worker's first query; it is measured too (a cold start counts)
    const searchTimes = await page.evaluate((t) => window.__perfSearch?.(t) ?? [], terms);
    const scans: ScanTiming[] = [];
    await page.getByTestId('pos-search-input').focus();
    for (const code of codes.scans) {
      await page.evaluate(() => window.__perfArmScan?.());
      await scanLikeAScanner(cdp, code);
      const r = await page.evaluate(() => window.__perfScanResult?.());
      if (!r) throw new Error('scan timer missing');
      scans.push(r);
    }
    console.log(`[PERF_SCANS_X${String(rate)}]`, JSON.stringify(scans));
    // The same pack scanned again (a second box for the customer): it adds to its line, which
    // plans the whole request again. Same budget as a new line.
    const repeats: ScanTiming[] = [];
    for (const code of codes.scans.slice(0, 4)) {
      await page.evaluate(() => window.__perfArmScan?.('qty'));
      await scanLikeAScanner(cdp, code);
      const r = await page.evaluate(() => window.__perfScanResult?.());
      if (!r) throw new Error('scan timer missing');
      repeats.push(r);
    }
    console.log(`[PERF_REPEAT_SCANS_X${String(rate)}]`, JSON.stringify(repeats));

    // ---- another till's sale arrives while this till's cart is open (review R3-M4) ------------
    // The app's own "other devices' changes" path, as a sync pull calls it, for a sale of three
    // products; two packs are scanned at once behind it. Before: the whole catalogue was read again
    // (1.5 to 2 s on this shelf), the first scan waited for it and the second was thrown away.
    const remoteIds = await page.evaluate(
      (codes) => codes.map((c) => window.__DAWA_TEST_POS_STORE__?.productIdOfBarcode(c) ?? ''),
      codes.remoteSale,
    );
    const loadsBefore = await page.evaluate(() => window.__DAWA_TEST_POS_STORE__?.fullLoads());
    await page.evaluate((ids) => {
      window.__perfArmLines?.(2);
      window.__DAWA_TEST_POS_STORE__?.remoteChange({
        opTypes: ['sale.completed'],
        productIds: ids,
        batchIds: [],
      });
    }, remoteIds);
    await scanLikeAScanner(cdp, codes.behind[0] ?? '');
    await scanLikeAScanner(cdp, codes.behind[1] ?? '');
    const lines = await page.evaluate(() => window.__perfLines?.());
    // A full load can start a moment after the notice: give it the time it would take.
    await page.waitForTimeout(3_000);
    const loadsAfter = await page.evaluate(() => window.__DAWA_TEST_POS_STORE__?.fullLoads());
    const remoteSale = {
      firstLineMs: Math.round(lines?.at[0] ?? NaN),
      secondLineMs: Math.round(lines?.at[1] ?? NaN),
      linesAdded: lines?.at.length ?? 0,
      rescanReminder: lines?.rescan ?? null,
      fullLoads: (loadsAfter ?? NaN) - (loadsBefore ?? NaN),
    };
    results[`remoteSaleX${String(rate)}`] = remoteSale;
    console.log(`[PERF_REMOTE_SALE_X${String(rate)}]`, JSON.stringify(remoteSale));
    expect(remoteSale.linesAdded, 'both scans behind a remote sale add their line').toBe(2);
    expect(remoteSale.fullLoads, 'a remote sale reads no whole catalogue').toBe(0);
    const refused = scans.filter((r) => !r.ok);
    const scanTimes = scans.filter((r) => r.ok).map((r) => r.fromFirstKeyMs);
    const repeatTimes = repeats.filter((r) => r.ok).map((r) => r.fromFirstKeyMs);
    const row = {
      searchP95Ms: Math.round(p95(searchTimes)),
      searchMedianMs: Math.round(median(searchTimes)),
      searchMaxMs: Math.round(Math.max(...searchTimes)),
      searchSamples: searchTimes.length,
      scanMaxMs: Math.round(Math.max(...scanTimes)),
      scanMedianMs: Math.round(median(scanTimes)),
      scanFromEnterMaxMs: Math.round(
        Math.max(...scans.filter((r) => r.ok).map((r) => r.fromEnterMs)),
      ),
      scanKeyGapMaxMs: Math.round(Math.max(...scans.map((r) => r.maxKeyGapMs))),
      scanSamples: scanTimes.length,
      scanRefused: refused.length,
      repeatScanMaxMs: Math.round(Math.max(...repeatTimes)),
      repeatScanMedianMs: Math.round(median(repeatTimes)),
      repeatScanMissed: repeats.length - repeatTimes.length,
    };
    results[`x${String(rate)}`] = row;
    console.log(`[PERF_BUDGETS_X${String(rate)}]`, JSON.stringify(row));
    // Every scan adds its line: a refused or truncated scan (R3-M6) fails the run, with what it said.
    expect(refused, 'scans the till refused or read short').toEqual([]);
    expect(
      repeats.filter((r) => !r.ok),
      'repeat scans that did not add to their line',
    ).toEqual([]);
    if (rate === 1) {
      // The uniform upper bound: as if the workers were slowed THROTTLE x as well.
      const bound = {
        searchP95Ms: row.searchP95Ms * THROTTLE,
        scanMaxMs: row.scanMaxMs * THROTTLE,
      };
      results['uniformUpperBound'] = bound;
      console.log(`[PERF_UNIFORM_X${String(THROTTLE)}_BOUND]`, JSON.stringify(bound));
      expect(
        bound.searchP95Ms,
        'search p95 if every thread were 4x slower (budget 50 ms)',
      ).toBeLessThan(50);
      expect(
        bound.scanMaxMs,
        'scan to line if every thread were 4x slower (budget 100 ms)',
      ).toBeLessThan(100);
    } else {
      expect(row.searchP95Ms, 'search p95, main thread throttled (budget 50 ms)').toBeLessThan(50);
      expect(row.scanMaxMs, 'scan to line, main thread throttled (budget 100 ms)').toBeLessThan(
        100,
      );
      expect(
        row.repeatScanMaxMs,
        'repeat scan, main thread throttled (budget 100 ms)',
      ).toBeLessThan(100);
    }
  }

  // ---- cold start to ready-to-sell -------------------------------------------------------
  const cold = async (): Promise<{ toSignInMs: number; toReadyMs: number }> => {
    const c0 = Date.now();
    await page.goto('/', { waitUntil: 'commit' });
    await page.locator('[data-testid^="login-user-"]').first().waitFor();
    // sign-in screen up: the database is open, migrated and the licence verified
    const toSignInMs = Date.now() - c0;
    await signInOwner(page);
    // an in-progress cart survives the restart (PLAN §4.1 "power cut mid-sale")
    await expect(page.getByTestId('pos-cart-lines').locator('li')).not.toHaveCount(0);
    await expect(async () => {
      await page.getByTestId('pos-search-input').fill('pcm');
      await expect(page.getByTestId('pos-search-results').locator('li').first()).toBeVisible({
        timeout: 500,
      });
    }).toPass({ timeout: 15_000 });
    return { toSignInMs, toReadyMs: Date.now() - c0 };
  };
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const coldUnthrottled = await cold();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
  const coldThrottled = await cold();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  results['coldStartX1'] = coldUnthrottled;
  results[`coldStartX${String(THROTTLE)}`] = coldThrottled;
  console.log(
    '[PERF_COLD]',
    JSON.stringify({ x1: coldUnthrottled, [`x${String(THROTTLE)}`]: coldThrottled }),
  );
  // First open includes the lazy dashboard chunk, a one-day ledger read and the rendered cards.
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
  const dashboardButton = page.getByTestId('nav-dashboard');
  await expect(dashboardButton).toBeVisible();
  const dashboardStart = Date.now();
  await dashboardButton.click();
  await expect(page.getByRole('region', { name: 'Net sales' })).toContainText(/UGX [\d,]+/);
  const dashboardMs = Date.now() - dashboardStart;
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  results[`dashboardX${String(THROTTLE)}Ms`] = dashboardMs;
  console.log('[PERF_DASHBOARD]', JSON.stringify({ throttle: THROTTLE, dashboardMs }));
  expect(dashboardMs, 'dashboard first open, main thread throttled').toBeLessThan(1_500);

  // Budgets. Ready-to-sell stays at the PLAN's 4 s: the last 8 CI runs of this job (before PERF1)
  // gave 2.7 to 3.9 s at 4x (median about 3.0 s), so a lower figure would fail on noise alone. The
  // sign-in screen budget (PERF1) is new: those runs gave 0.5 to 1.2 s at 4x, so 1.8 s catches a real
  // regression with margin. "Ready" includes typing the PIN and the first search. If the whole PC
  // were 4x slower (the workers that build the index and run SQLite too) the figure would be about
  // 4x the unthrottled one: printed and flagged, because CI cannot prove it, only the real PC can
  // (RUNBOOK §11; the Speed check shows this PC's real start-up times).
  const coldUniformBound = coldUnthrottled.toReadyMs * THROTTLE;
  results['coldStartUniformBoundMs'] = coldUniformBound;
  console.log(
    '[PERF_COLD_UNIFORM_BOUND]',
    JSON.stringify({
      coldStartUniformBoundMs: coldUniformBound,
      budgetMs: COLD_READY_BUDGET_MS,
      atRisk: coldUniformBound > COLD_READY_BUDGET_MS,
    }),
  );
  expect(
    coldThrottled.toSignInMs,
    `cold start to the sign-in screen (budget ${String(COLD_SIGN_IN_BUDGET_MS)} ms), main thread throttled`,
  ).toBeLessThan(COLD_SIGN_IN_BUDGET_MS);
  expect(
    coldThrottled.toReadyMs,
    `cold start to ready-to-sell (budget ${String(COLD_READY_BUDGET_MS)} ms), main thread throttled`,
  ).toBeLessThan(COLD_READY_BUDGET_MS);

  console.log('[PERF_SUMMARY]', JSON.stringify(results));
});
