import { expect, test, type Page } from '@playwright/test';
import { goTo } from './nav-helpers.js';
import { openApp, openShiftOnPos, waitForSearchReady } from './auth-helpers.js';

/**
 * UI1 visual snapshots: the app shell and the retail POS at desktop (1280) and phone (390) width,
 * in light, dark and reduced-effects ("Reduce effects" performance mode).
 *
 * Opt-in (`DAWA_VISUAL=1`): pixel baselines depend on the machine's fonts and Chromium build, so the
 * baselines in `e2e/visual.spec.ts-snapshots/` are produced by the `Visual snapshots` workflow or
 * locally with `--update-snapshots`, and are NOT part of the quick CI suite.
 *
 *   DAWA_VISUAL=1 pnpm test:e2e e2e/visual.spec.ts --update-snapshots   # write / refresh
 *   DAWA_VISUAL=1 pnpm test:e2e e2e/visual.spec.ts                      # compare
 *
 * The screenshots in docs/design/ are copies of these baselines.
 */
test.skip(process.env['DAWA_VISUAL'] !== '1', 'opt-in: set DAWA_VISUAL=1');

type Mode = 'light' | 'dark' | 'reduced';
const MODES: Mode[] = ['light', 'dark', 'reduced'];
const SIZES = [
  { name: '1280', width: 1280, height: 800 },
  { name: '390', width: 390, height: 844 },
] as const;

/** Applies the theme and the Reduce effects choice before the app starts. */
async function prepare(page: Page, mode: Mode, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.emulateMedia({
    colorScheme: mode === 'dark' ? 'dark' : 'light',
    reducedMotion: 'no-preference',
  });
  await page.addInitScript(
    ({ effects }) => {
      localStorage.setItem('dawa.appearance.v1', JSON.stringify({ theme: 'system', effects }));
    },
    { effects: mode === 'reduced' ? 'on' : 'off' },
  );
}

async function seedPos(page: Page): Promise<void> {
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('__DAWA_TEST_SEED_POS__ not available');
    await win.__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
}

/** Three lines in the cart, the way a cashier would put them there. */
async function fillCart(page: Page): Promise<void> {
  const search = page.getByTestId('pos-search-input');
  await search.focus();
  for (const [text, hit] of [
    ['pcm', 'Panadol'],
    ['amox', 'Amoxyl'],
    ['coartem', 'Coartem'],
  ] as const) {
    await search.fill(text);
    await expect(page.getByTestId('pos-search-results')).toContainText(hit);
    await page.keyboard.press('Enter');
  }
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 26,000');
}

for (const size of SIZES) {
  for (const mode of MODES) {
    test(`shell + retail POS, ${size.name}px, ${mode}`, async ({ page }) => {
      await prepare(page, mode, size.width, size.height);
      await openApp(page);
      await seedPos(page);
      await openShiftOnPos(page);

      // The Sell screen keeps a blank slot for the expiry banner while its first read is under way
      // (so the till never moves under the cashier). With no expiring stock the slot goes once the
      // read is done. Screenshot only after that, or the page sits 48-64px lower than the baseline.
      await expect(page.getByTestId('expiry-banner-slot')).toHaveCount(0);

      // No horizontal scroll at any width.
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);

      // The look is what the setting says: blur only in the full mode.
      const blur = await page
        .locator('header.ds-topbar')
        .evaluate((el) => getComputedStyle(el).backdropFilter);
      if (mode === 'reduced') expect(blur).toBe('none');
      else expect(blur).toContain('blur');

      await page.getByTestId('pos-search-input').fill('');
      await expect(page).toHaveScreenshot(`pos-empty-${size.name}-${mode}.png`, {
        fullPage: false,
        animations: 'disabled',
        maxDiffPixelRatio: 0.02,
      });

      await fillCart(page);
      await expect(page).toHaveScreenshot(`pos-cart-${size.name}-${mode}.png`, {
        fullPage: true,
        animations: 'disabled',
        maxDiffPixelRatio: 0.02,
      });

      await page.getByTestId('open-tender-btn').click();
      await expect(page.getByRole('dialog', { name: 'Tender Payment' })).toBeVisible();
      await expect(page).toHaveScreenshot(`pos-tender-${size.name}-${mode}.png`, {
        animations: 'disabled',
        maxDiffPixelRatio: 0.02,
      });
    });
  }
}

/** Every design-system component, light and dark (docs/design/DESIGN_SYSTEM.md uses these). */
const GALLERY_SECTIONS = [
  'glass',
  'toolbar',
  'nav',
  'buttons',
  'pills',
  'stats',
  'inputs',
  'table',
  'modal',
] as const;

for (const mode of ['light', 'dark'] as const) {
  test(`design system gallery, ${mode}`, async ({ page }) => {
    await prepare(page, mode, 1100, 900);
    await page.goto('/?ds=1');
    await expect(page.getByTestId('ds-gallery')).toBeVisible();
    for (const id of GALLERY_SECTIONS) {
      await expect(page.getByTestId(`ds-${id}`)).toHaveScreenshot(`ds-${id}-${mode}.png`, {
        animations: 'disabled',
        maxDiffPixelRatio: 0.02,
      });
    }
  });
}

/**
 * The Alerts screen prints the time of its last check ("Last checked 12:10:41 PM"). Its width depends
 * on the second and on the machine's locale, which moves the line breaks and made the 390px baseline
 * differ by a few percent. Pin the text before the screenshot.
 */
async function freezeClockText(page: Page): Promise<void> {
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="alerts-last-run"]');
    if (el) el.textContent = 'Last checked 12:00:00 PM.';
  });
}

/**
 * Every other screen, so a change to the shared look shows up in one place. Light and dark at 1280,
 * light at 390 (the phone layout: bottom bar and stacked cards).
 */
const SCREENS = [
  ['products', 'nav-products'],
  ['receive', 'nav-receiving'],
  ['wholesale', 'nav-wholesale'],
  ['reports', 'nav-reports'],
  ['alerts', 'nav-alerts'],
  ['users', 'nav-users'],
  ['backups', 'nav-backup'],
  ['licence', 'nav-licence'],
] as const;

for (const [width, mode] of [
  [1280, 'light'],
  [1280, 'dark'],
  [390, 'light'],
] as const) {
  test(`all screens, ${String(width)}px, ${mode}`, async ({ page }) => {
    test.setTimeout(120_000);
    await prepare(page, mode, width, width === 390 ? 844 : 800);
    await openApp(page);
    await seedPos(page);
    for (const [name, testId] of SCREENS) {
      await goTo(page, testId);
      await page.waitForTimeout(400);
      await freezeClockText(page);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect.soft(overflow, `${name} scrolls sideways`).toBeLessThanOrEqual(0);
      await expect(page).toHaveScreenshot(`screen-${name}-${String(width)}-${mode}.png`, {
        animations: 'disabled',
        maxDiffPixelRatio: 0.02,
      });
    }
  });
}
