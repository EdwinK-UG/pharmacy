import { expect, test, type Page } from '@playwright/test';
import { openApp } from './auth-helpers.js';

/**
 * Count screen: what the system already holds for an item (the "already holds" warning) is read
 * from the database after its form opens. The old screen moved the cursor to Quantity when that read
 * finished, so an expiry being typed at that moment went into the quantity ("106/2028"): the line
 * was refused and never showed. That was the "Add to section" flake in start-over, pack-photo and
 * onboarding on CI. Here the database's answers are held and let go while Expiry has the cursor and
 * before its text is typed (what `fill` does: the field, then the text), so that order happens on
 * every run, not one in fifty.
 */

async function seed(page: Page): Promise<void> {
  await openApp(page);
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    await win.__DAWA_TEST_SEED_POS__?.();
  });
}

/** Messages to the app's workers (the database is one) wait while held, then go in order. */
async function holdWorkerMessages(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __e2eHoldWorkers: boolean;
      __e2eHeld: Array<() => void>;
      __e2eReleaseWorkers: () => void;
    };
    w.__e2eHoldWorkers = false;
    w.__e2eHeld = [];
    const post = Worker.prototype.postMessage as (...args: unknown[]) => void;
    Worker.prototype.postMessage = function (this: Worker, ...args: unknown[]) {
      if (w.__e2eHoldWorkers) w.__e2eHeld.push(() => post.apply(this, args));
      else post.apply(this, args);
    } as typeof Worker.prototype.postMessage;
    w.__e2eReleaseWorkers = () => {
      w.__e2eHoldWorkers = false;
      for (const send of w.__e2eHeld.splice(0)) send();
    };
  });
}

test('count screen: the item details arriving late leave the cursor where the person is typing', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await holdWorkerMessages(page);
  await seed(page);
  await page.getByTestId('nav-products').click();
  await page.getByTestId('count-opening-stock-btn').click();
  await page.getByTestId('oc-start').click();
  await page.getByTestId('oc-search').fill('panadol');
  const suggestion = page.getByTestId('oc-suggestion-product').first();
  await expect(suggestion).toBeVisible();

  await page.evaluate(() => {
    (window as unknown as { __e2eHoldWorkers: boolean }).__e2eHoldWorkers = true;
  });
  await suggestion.click();
  await page.getByTestId('oc-qty').fill('1');
  await page.getByTestId('oc-expiry').focus();
  await page.evaluate(() => {
    (window as unknown as { __e2eReleaseWorkers: () => void }).__e2eReleaseWorkers();
  });
  // The database has answered (Panadol has stock from the seed) ...
  await expect(page.getByTestId('oc-double-warning')).toContainText('already holds');
  // ... and anything the screen queued on that answer has run. An ordering yield, not a wait:
  // timers with the same delay run in the order they were queued, and the old screen queued its
  // cursor move before the warning could show.
  await page.evaluate(() => new Promise((resolve) => window.setTimeout(resolve, 0)));
  await page.keyboard.insertText('06/2028');

  await expect(page.getByTestId('oc-expiry')).toBeFocused();
  await expect(page.getByTestId('oc-qty')).toHaveValue('1');
  await expect(page.getByTestId('oc-expiry')).toHaveValue('06/2028');
  await page.getByTestId('oc-save').click();
  await expect(page.getByTestId('oc-line')).toHaveCount(1);
  await expect(page.getByTestId('oc-line').first()).toContainText('exp 06/2028');
  await expect(page.getByTestId('oc-error')).toHaveCount(0);
});
