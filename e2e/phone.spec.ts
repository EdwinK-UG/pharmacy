import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import {
  CASHIER,
  openApp,
  openShiftOnPos,
  seedUsers,
  signIn,
  waitForSearchReady,
} from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

/**
 * PH1: the main screens on a phone. Runs in the `pixel-7` and `iphone-14` projects (see
 * playwright.config.ts): their viewport, pixel ratio, touch and user agent, on Chromium. WebKit is
 * not installed in CI, so real Safari is checked by hand on a phone.
 *
 * The camera is a stand-in: `getUserMedia` returns a canvas stream that shows a barcode (made-up
 * product from the demo seed), so the app's own scanner decodes it. With PHONE_SHOTS=<dir> the tests
 * also write the screenshots used in the PR.
 */
const PANADOL_CODE = '6161100123456';
const SHOTS = process.env['PHONE_SHOTS'];

test.skip(({ viewport }) => (viewport?.width ?? 1280) >= 640, 'phone projects only');

/**
 * Draws `code` as a Code 128 barcode on a canvas and serves it as the camera. (The demo seed's
 * made-up EAN-13 numbers do not pass the EAN check digit, so a real EAN symbol would be rejected by
 * the decoder; Code 128 carries the same digits.) The symbol comes from the same zxing-wasm package
 * the app decodes with.
 */
async function installFakeCamera(page: Page, code: string): Promise<void> {
  const require = createRequire(new URL('../apps/web/package.json', import.meta.url));
  const mod = (await import(pathToFileURL(require.resolve('zxing-wasm/writer')).href)) as {
    writeBarcode?: (t: string, o: object) => Promise<{ svg: string; error: string }>;
    default?: { writeBarcode: (t: string, o: object) => Promise<{ svg: string; error: string }> };
  };
  const write = mod.writeBarcode ?? mod.default?.writeBarcode;
  if (!write) throw new Error('zxing-wasm writer not found');
  const symbol = await write(code, { format: 'Code128', withQuietZones: true });
  expect(symbol.error).toBe('');
  const svg = `data:image/svg+xml;base64,${Buffer.from(symbol.svg).toString('base64')}`;
  await page.addInitScript((src) => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const img = new Image();
    img.src = src;
    const draw = () => {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, 640, 360);
      if (img.complete && img.naturalWidth > 0) {
        const w = 560;
        const h = Math.round((w * img.naturalHeight) / img.naturalWidth);
        ctx.drawImage(img, 40, Math.round((360 - Math.min(h, 300)) / 2), w, Math.min(h, 300));
      }
    };
    draw();
    const stream = canvas.captureStream(10);
    setInterval(draw, 100);
    const media = navigator.mediaDevices;
    if (media) media.getUserMedia = () => Promise.resolve(stream);
  }, svg);
}

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over).toBeLessThanOrEqual(0);
}

/** Every visible button and field in `selector` is at least 44px each way (checkboxes aside). */
async function expectTouchTargets(page: Page, selector: string): Promise<void> {
  const small = await page.evaluate((sel) => {
    const out: string[] = [];
    for (const root of document.querySelectorAll(sel)) {
      for (const el of root.querySelectorAll<HTMLElement>('button, select, input, textarea')) {
        const type = el.getAttribute('type');
        if (type === 'checkbox' || type === 'radio' || type === 'file') continue;
        if (el.classList.contains('sr-only')) continue;
        const b = el.getBoundingClientRect();
        if (b.width === 0 || b.height === 0) continue;
        if (b.width < 43.5 || b.height < 43.5) {
          out.push(
            `${el.tagName} ${el.getAttribute('data-testid') ?? el.textContent?.slice(0, 20) ?? ''} ${String(Math.round(b.width))}x${String(Math.round(b.height))}`,
          );
        }
      }
    }
    return out;
  }, selector);
  expect(small).toEqual([]);
}

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

test('phone: a sale with a scanned barcode, sticky Pay, tender as a bottom sheet', async ({
  page,
}, testInfo) => {
  await installFakeCamera(page, PANADOL_CODE);
  await openApp(page);
  await page.evaluate(async () => {
    await (
      window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> }
    ).__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
  await openShiftOnPos(page);

  // navigation: the bottom bar, no side rail, targets 44px
  await expect(page.locator('nav.ds-bottombar')).toBeVisible();
  await expect(page.locator('aside.ds-side')).toBeHidden();
  await expectTouchTargets(page, 'nav.ds-bottombar');
  await expectNoSidewaysScroll(page);

  // keyboard shortcut hints are for the desktop
  await expect(page.getByTestId('pos-help-btn')).toBeHidden();
  await expect(page.getByTestId('open-tender-btn').getByText('Pay', { exact: true })).toBeVisible();
  await expect(page.getByTestId('open-tender-btn').locator('.ds-hide-phone')).toBeHidden();
  await shot(page, `${testInfo.project.name}-sell-empty`);

  // scan with the camera: the line lands in the cart
  await page.getByTestId('scan-camera-btn').click();
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500', { timeout: 15_000 });

  // search and cart are stacked: the cart sits below the search field
  const search = await page.getByTestId('pos-search-input').boundingBox();
  const cartLine = await page.getByTestId('cart-total').boundingBox();
  expect(search).not.toBeNull();
  expect(cartLine).not.toBeNull();
  if (search && cartLine) expect(cartLine.y).toBeGreaterThan(search.y);

  // the total and Pay stay on screen above the bottom bar, even with a long cart
  for (const term of ['amox', 'coartem']) {
    await page.getByTestId('pos-search-input').fill(term);
    await expect(page.getByTestId('pos-search-results').locator('li').first()).toBeVisible();
    await page.getByTestId('pos-search-input').press('Enter');
  }
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 26,000');
  await page.evaluate(() => window.scrollTo(0, 0));
  const vh = page.viewportSize()?.height ?? 0;
  const pay = page.getByTestId('open-tender-btn');
  const payBox = await pay.boundingBox();
  expect(payBox).not.toBeNull();
  if (payBox) expect(payBox.y + payBox.height).toBeLessThanOrEqual(vh);
  await expect(pay).toBeInViewport();
  await expect(page.getByTestId('cart-total')).toBeInViewport();
  await expectTouchTargets(page, '[data-testid="pos-cart"], .ds-actionbar');
  await expectNoSidewaysScroll(page);
  await shot(page, `${testInfo.project.name}-sell-cart`);

  // tender: a bottom sheet
  await pay.click();
  const dialog = page.getByRole('dialog', { name: 'Tender Payment' });
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    expect(Math.round(box.y + box.height)).toBe(vh);
    expect(box.x).toBeLessThanOrEqual(1);
  }
  await expectTouchTargets(page, '[role="dialog"]');
  await shot(page, `${testInfo.project.name}-tender-sheet`);
  await dialog.getByTestId('complete-sale-btn').scrollIntoViewIfNeeded();
  await page.getByRole('button', { name: /^Cancel/ }).click();
  await expect(dialog).toBeHidden();

  // exact cash completes the sale
  await page.getByTestId('exact-cash-btn').click();
  await expect(page.getByTestId('pos-status-banner')).toContainText('UGX 26,000');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');
});

test('phone: receiving shows each line as a card with batch, expiry and qty editable', async ({
  page,
}, testInfo) => {
  await installFakeCamera(page, PANADOL_CODE);
  await openApp(page);
  await page.evaluate(async () => {
    await (
      window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> }
    ).__DAWA_TEST_SEED_POS__();
  });
  await goTo(page, 'nav-receiving');
  await expect(page.getByTestId('receiving-view')).toBeVisible();
  await expectNoSidewaysScroll(page);
  await expectTouchTargets(page, '[data-testid="receiving-view"]');

  await page.getByTestId('grn-add-line-btn').click();
  const card = page.getByTestId('grn-line-0');
  await card.getByPlaceholder('Item description').fill('PANADOL 500MG TABS');
  const panadol = await page
    .getByTestId('grn-line-product-0')
    .locator('option', { hasText: 'Panadol' })
    .first()
    .getAttribute('value');
  expect(panadol).toBeTruthy();
  await page.getByTestId('grn-line-product-0').selectOption(panadol ?? '');
  await page.getByTestId('grn-line-batch-0').fill('PCM-5555');
  await page.getByTestId('grn-line-expiry-0').fill('2028-09-30');
  await card.getByTitle('Invoiced qty').fill('12');
  await card.getByTitle('Received qty').fill('10');
  await expect(page.getByTestId('grn-line-batch-0')).toHaveValue('PCM-5555');
  await expect(page.getByTestId('grn-line-expiry-0')).toHaveValue('2028-09-30');
  await expect(card.getByTitle('Received qty')).toHaveValue('10');

  // a card, not a wide table: it fits the screen and each field fills its width
  const vw = page.viewportSize()?.width ?? 0;
  const cardBox = await card.boundingBox();
  expect(cardBox).not.toBeNull();
  if (cardBox) {
    expect(cardBox.x).toBeGreaterThanOrEqual(0);
    expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(vw);
  }
  await expect(page.locator('table.grn-lines thead')).toBeHidden();
  await expectTouchTargets(page, '[data-testid="grn-line-0"]');
  await expectNoSidewaysScroll(page);
  await card.scrollIntoViewIfNeeded();
  await shot(page, `${testInfo.project.name}-receive-card`);

  // scan to tick with the camera: the scanned pack ticks the matching line
  await page.getByTestId('grn-scan-camera').click();
  await expect(page.getByTestId('grn-line-verify-0')).toBeChecked({ timeout: 15_000 });
  await expectNoSidewaysScroll(page);
});

test('phone: stock search shows cards and a camera scan fills the search', async ({
  page,
}, testInfo) => {
  await installFakeCamera(page, PANADOL_CODE);
  await openApp(page);
  await page.evaluate(async () => {
    await (
      window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> }
    ).__DAWA_TEST_SEED_POS__();
  });
  await goTo(page, 'nav-products');
  const list = page.getByTestId('catalogue-list');
  await expect(list).toBeVisible();
  await expectNoSidewaysScroll(page);
  await expectTouchTargets(page, '[data-testid="products-search"]');

  await page.getByTestId('products-search').fill('amox');
  await expect(page.getByTestId('catalogue-item')).toHaveCount(1);
  await expect(page.getByTestId('catalogue-item')).toContainText('Amoxyl');
  await expect(page.getByTestId('catalogue-item')).toContainText('on hand');
  await expectTouchTargets(page, '[data-testid="catalogue-list"]');
  await expectNoSidewaysScroll(page);
  await shot(page, `${testInfo.project.name}-stock-search`);

  await page.getByTestId('products-search').fill('');
  await page.getByTestId('scan-camera-btn').click();
  await expect(page.getByTestId('products-search')).toHaveValue(PANADOL_CODE, { timeout: 15_000 });
  await expect(page.getByTestId('catalogue-item')).toHaveCount(1);
  await expect(page.getByTestId('catalogue-item')).toContainText('Panadol');

  // the product's edit sheet opens from the row menu and fits the screen
  await page.getByTestId('products-search').fill('');
  await page.getByTestId('item-more').first().click();
  const menu = await page.getByTestId('item-edit').boundingBox();
  const vw = page.viewportSize()?.width ?? 0;
  expect(menu).not.toBeNull();
  if (menu) {
    expect(menu.x).toBeGreaterThanOrEqual(0);
    expect(menu.x + menu.width).toBeLessThanOrEqual(vw);
  }
  await page.getByTestId('item-edit').click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByTestId('edit-product')).toBeVisible();
  const box = await sheet.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(vw);
  }
  await expectTouchTargets(page, '[role="dialog"]');
  await expectNoSidewaysScroll(page);
  await shot(page, `${testInfo.project.name}-product-edit`);
  await page.getByTestId('edit-product-close').click();
  await expect(sheet).toBeHidden();
});

test('phone: lock screen, sign-in, expiry banner and toasts fit', async ({ page }, testInfo) => {
  await openApp(page);
  await seedUsers(page);
  await page.evaluate(async () => {
    const win = window as unknown as {
      __DAWA_TEST_SEED_POS__: () => Promise<void>;
      __DAWA_TEST_SEED_EXPIRY__?: (tiers?: string[]) => Promise<void>;
    };
    await win.__DAWA_TEST_SEED_POS__();
    await win.__DAWA_TEST_SEED_EXPIRY__?.(['urgent']);
  });

  // expiry banner: thumb-sized buttons, no sideways scroll, nothing wider than the screen
  const banner = page.getByTestId('expiry-banner');
  await expect(banner).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('expiry-banner-toggle').click();
  await expect(page.getByTestId('expiry-banner-detail')).toBeVisible();
  await expectTouchTargets(
    page,
    '[data-testid="expiry-banner"], [data-testid="expiry-banner-detail"]',
  );
  await expectNoSidewaysScroll(page);
  await shot(page, `${testInfo.project.name}-expiry-banner`);
  await page.getByTestId('expiry-banner-toggle').click();

  // lock screen
  await page.getByTestId('session-lock').click();
  await expect(page.getByTestId('login-users')).toBeVisible();
  await expectNoSidewaysScroll(page);
  await expectTouchTargets(page, '[data-testid="login-users"]');
  await shot(page, `${testInfo.project.name}-lock-screen`);

  // sign-in with a PIN
  await page.getByTestId(`login-user-${CASHIER.name}`).click();
  await expectTouchTargets(page, '[data-testid="login-pin"], [data-testid="login-submit"]');
  await shot(page, `${testInfo.project.name}-sign-in-pin`);
  await signIn(page, CASHIER.name, CASHIER.pin);

  // a toast sits inside the screen, above the bottom bar
  await page.evaluate(() => {
    const region = document.querySelector('.ds-toast-region');
    if (!region) return;
    const toast = document.createElement('div');
    toast.className = 'ds-toast ds-glass';
    toast.textContent = 'A long made-up toast message that has to wrap on a narrow phone screen';
    region.appendChild(toast);
  });
  const region = page.locator('.ds-toast-region');
  if ((await region.count()) > 0) {
    const r = await region.boundingBox();
    const vw = page.viewportSize()?.width ?? 0;
    if (r && r.width > 0) {
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.x + r.width).toBeLessThanOrEqual(vw);
    }
  }
  await expectNoSidewaysScroll(page);
});
