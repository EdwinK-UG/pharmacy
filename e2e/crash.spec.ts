import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import { openApp, signInOwner, waitForSearchReady } from './auth-helpers.js';

/**
 * M14: the browser half of the crash test (HANDOFF §4 rule 10, PLAN §4.1). The whole browser is
 * killed with SIGKILL while a sale is half built (no unload handler, no flush, no close), then
 * started again on the same profile folder, the way the app is reopened after a crash or a power cut:
 *  - the sale that had been committed before the crash is still there, and the ledger verifies;
 *  - the cart that was being built is restored line for line.
 * The database half (SIGKILL of a native process, WAL + synchronous = FULL) is
 * packages/core/src/crash-recovery.test.ts.
 */
declare global {
  interface Window {
    __DAWA_TEST_SEED_POS__?: () => Promise<void>;
    __DAWA_TEST_LEDGER_STATS__?: () => Promise<{
      sales: number;
      saleLines: number;
      ops: number;
      integrityValid: boolean;
    }>;
  }
}

test('a SIGKILLed browser loses no committed sale and restores the cart being built', async ({
  baseURL,
}) => {
  test.setTimeout(120_000);
  const profile = mkdtempSync(join(tmpdir(), 'dawa-crash-profile-'));
  const launch = () =>
    chromium.launchPersistentContext(profile, {
      baseURL: baseURL ?? 'http://127.0.0.1:4173',
      ...(process.env['DAWA_CHROMIUM_PATH']
        ? { executablePath: process.env['DAWA_CHROMIUM_PATH'] }
        : {}),
    });
  try {
    const first = await launch();
    const page = first.pages()[0] ?? (await first.newPage());
    await openApp(page);
    await page.evaluate(async () => {
      await window.__DAWA_TEST_SEED_POS__?.();
    });
    await waitForSearchReady(page);
    const search = page.getByTestId('pos-search-input');
    await search.focus();

    // 1. a completed sale (committed)
    await search.fill('pcm');
    await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
    await page.keyboard.press('Enter');
    await page.keyboard.press('F9');
    await expect(page.getByTestId('print-status')).toContainText('Receipt');
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');
    const before = await page.evaluate(() => window.__DAWA_TEST_LEDGER_STATS__?.());
    expect(before).toMatchObject({ sales: 1, saleLines: 1, integrityValid: true });

    // 2. a second cart, half built and never paid
    for (const [text, hit] of [
      ['amox', 'Amoxyl'],
      ['coartem', 'Coartem'],
    ] as const) {
      await search.fill(text);
      await expect(page.getByTestId('pos-search-results')).toContainText(hit);
      await page.keyboard.press('Enter');
    }
    await expect(page.getByTestId('pos-cart-lines').locator('li')).toHaveCount(2);
    const totalBefore = await page.getByTestId('cart-total').innerText();
    expect(totalBefore).toBe('UGX 23,500');

    // The ledger (SQLite, synchronous = FULL) is safe at every instant, which is what this test is
    // about. Browser localStorage, which holds the device key, the ledger device id and the backup key set written once at
    // first run, is flushed to disk a few seconds late by Chromium: found by this very test, a kill
    // inside that window forgets the device key and the ledger device id ("Licence needed", fixed by the owner's recovery path,
    // Q55). So the kill comes after a normal pause; RUNBOOK §11 tells the owner not to pull the plug in
    // the first minute after activation or key set-up.
    await page.waitForTimeout(12_000);
    // 3. the browser dies with no chance to clean up: SIGKILL every process of this profile
    spawnSync('pkill', ['-9', '-f', profile]);
    await first.close().catch(() => undefined);

    // 4. "restart": the browser started again on the same profile, the app opened again
    const second = await launch();
    try {
      const again = second.pages()[0] ?? (await second.newPage());
      await again.goto('/');
      await signInOwner(again);
      await expect(again.getByTestId('pos-cart-lines').locator('li')).toHaveCount(2, {
        timeout: 30_000,
      });
      await expect(again.getByTestId('cart-total')).toHaveText(totalBefore);

      const after = await again.evaluate(() => window.__DAWA_TEST_LEDGER_STATS__?.());
      expect(after).toMatchObject({ sales: 1, saleLines: 1, integrityValid: true });
      expect(after?.ops).toBeGreaterThanOrEqual(before?.ops ?? 0);

      // and the till still sells: pay the restored cart
      await again.getByTestId('pos-search-input').focus();
      await again.keyboard.press('F9');
      await expect(again.getByTestId('print-status')).toContainText('Receipt');
      const final = await again.evaluate(() => window.__DAWA_TEST_LEDGER_STATS__?.());
      expect(final).toMatchObject({ sales: 2, saleLines: 3, integrityValid: true });
    } finally {
      await second.close().catch(() => undefined);
    }
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});
