import { spawn, type ChildProcess } from 'node:child_process';
import { expect, test, type Page } from '@playwright/test';

/**
 * Cold-start measurement (PERF1). Reproducible: `pnpm test:coldstart`.
 *
 * A TEST build with the FULL sample set loaded (the whole NDA register, about 5,100 products),
 * measured the way the owner feels it: the app is opened again in a fresh page (new JavaScript, the
 * service worker and the database file already on disk, as after closing and opening the browser or
 * the desktop app) and the clock runs to
 *   1. the sign-in screen visible and the PIN box usable ("sign-in");
 *   2. Sell ready after the PIN: a search for "pcm" shows a result ("sell ready").
 * At 1x and at 4x main-thread CPU throttle (Chromium CDP; the SQLite and search workers are NOT
 * slowed, so 4x is a lower bound for a slow PC). Real scrypt costs are used (no test override), so
 * the PIN check costs what it costs on the pilot PC. Prints `[COLD_START] {...}` lines; the numbers
 * recorded in docs/perf/COLD_START.md come from here.
 *
 * Budgets: asserted at 4x with margin (see BUDGET_* below, PLAN §4.1).
 */
const OWNER = { name: 'Olivia Owner', pin: '123456', password: 'owner-pass-1' };
// COLD_UNIFORM=1: run Chromium (via scripts/chromium-one-core.sh) on one core shared with three busy
// loops, so EVERY thread (SQLite and search workers too) is about 4x slower, not only the main thread.
const UNIFORM = process.env['COLD_UNIFORM'] === '1';
const RUNS = Number(process.env['COLD_RUNS'] ?? '3');
// Budgets at 4x main-thread throttle (PLAN §4.1, PERF1). Set from the achieved numbers + margin.
const BUDGET_SIGN_IN_MS = Number(process.env['BUDGET_SIGN_IN_MS'] ?? (UNIFORM ? '4000' : '2800'));
const BUDGET_SELL_READY_MS = Number(
  process.env['BUDGET_SELL_READY_MS'] ?? (UNIFORM ? '6000' : '4000'),
);

async function firstRun(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByTestId('eula-agree').check();
  await page.getByTestId('eula-name').fill(OWNER.name);
  await page.getByTestId('eula-accept').click();
  await page.getByTestId('fr-name').fill(OWNER.name);
  await page.getByTestId('fr-password').fill(OWNER.password);
  await page.getByTestId('fr-password2').fill(OWNER.password);
  await page.getByTestId('fr-pin').fill(OWNER.pin);
  await page.getByTestId('fr-pin2').fill(OWNER.pin);
  await page.getByTestId('fr-submit').click();
  await expect(page.getByTestId('session-user')).toHaveText(OWNER.name, { timeout: 60_000 });
}

interface Run {
  signInMs: number;
  sellReadyMs: number;
  /** In-page mark (ms since navigation start): the names are on screen. */
  loginReadyMark: number;
  /** In-page mark: the search index is built. */
  indexBuiltMark: number;
}

async function coldStart(page: Page): Promise<Run> {
  await page.addInitScript(() => {
    const w = window as unknown as { __long: Array<[number, number]> };
    w.__long = [];
    new PerformanceObserver((l) => {
      for (const e of l.getEntries())
        w.__long.push([Math.round(e.startTime), Math.round(e.duration)]);
    }).observe({ type: 'longtask', buffered: true });
  });
  const t0 = Date.now();
  await page.goto('/', { waitUntil: 'commit' });
  await page.getByTestId(`login-user-${OWNER.name}`).waitFor({ timeout: 60_000 });
  const namesMs = Date.now() - t0;
  await page.getByTestId(`login-user-${OWNER.name}`).click();
  await page.getByTestId('login-pin').waitFor();
  const signInMs = Date.now() - t0;
  await page.getByTestId('login-pin').fill(OWNER.pin);
  await page.getByTestId('login-submit').click();
  await page.getByTestId('pos-search-input').waitFor({ timeout: 60_000 });
  await expect(async () => {
    await page.getByTestId('pos-search-input').fill('pcm');
    await expect(page.getByTestId('pos-search-results').locator('li').first()).toBeVisible({
      timeout: 400,
    });
  }).toPass({ timeout: 60_000, intervals: [50, 100, 200] });
  const sellReadyMs = Date.now() - t0;
  // Where the time went: User Timing marks, in ms since navigation start.
  const marks = await page.evaluate(() =>
    Object.fromEntries(
      performance
        .getEntriesByType('mark')
        .filter((m) => m.name.startsWith('dawa:'))
        .map((m) => [m.name.slice(5), Math.round(m.startTime)]),
    ),
  );
  const long = await page.evaluate(() => (window as unknown as { __long: number[][] }).__long);
  console.log('[COLD_START_LONGTASKS]', JSON.stringify(long));
  console.log(
    '[COLD_START_MARKS]',
    JSON.stringify(marks),
    `names=${String(namesMs)} pin=${String(signInMs)}`,
  );
  return {
    signInMs,
    sellReadyMs,
    loginReadyMark: marks['login-ready'] ?? 0,
    indexBuiltMark: marks['index-built'] ?? 0,
  };
}

test('cold start with the full sample set: sign-in screen and Sell ready (1x and 4x)', async ({
  browser,
}) => {
  test.setTimeout(600_000);
  const context = await browser.newContext();
  const first = await context.newPage();
  await firstRun(first);
  await first.getByTestId('nav-products').click();
  await first.getByTestId('load-sample-data').click();
  await expect(first.getByTestId('sample-data-message')).toContainText(/Loaded \d+ products/, {
    timeout: 300_000,
  });
  // Let the service worker finish installing, then close the page: the next one is a cold start.
  await first.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
  });
  await first.close();

  const burners: ChildProcess[] = [];
  if (UNIFORM) {
    for (let i = 0; i < 3; i += 1) {
      burners.push(
        spawn('taskset', ['-c', '3', 'sh', '-c', 'while :; do :; done'], { stdio: 'ignore' }),
      );
    }
  }
  const out: Record<string, Run[]> = {};
  for (const rate of UNIFORM ? [1] : [1, 4]) {
    const runs: Run[] = [];
    for (let i = 0; i < RUNS; i += 1) {
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate });
      runs.push(await coldStart(page));
      await page.close();
    }
    out[`x${String(rate)}`] = runs;
    const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
    console.log(
      `[COLD_START${UNIFORM ? '_UNIFORM' : ''}] rate=${String(rate)}x signIn(median)=${String(med(runs.map((r) => r.signInMs)))}ms sellReady(median)=${String(med(runs.map((r) => r.sellReadyMs)))}ms runs=${JSON.stringify(runs)}`,
    );
  }
  for (const b of burners) b.kill('SIGKILL');
  const worst = (k: 'signInMs' | 'sellReadyMs') =>
    Math.max(...(out[UNIFORM ? 'x1' : 'x4'] ?? []).map((r) => r[k]));
  expect(worst('signInMs'), 'sign-in screen at 4x (budget)').toBeLessThan(BUDGET_SIGN_IN_MS);
  expect(worst('sellReadyMs'), 'Sell ready at 4x (budget)').toBeLessThan(BUDGET_SELL_READY_MS);
  await context.close();
});
