import { expect, test, type Page } from '@playwright/test';
import { barcodePhoto, installFakeCamera } from './fake-camera.js';
import {
  CASHIER,
  openApp,
  openShiftOnPos,
  seedUsers,
  OWNER,
  signIn,
  switchTo,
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

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over).toBeLessThanOrEqual(0);
}

/**
 * Every visible button and field in `selector` is at least 44px each way (checkboxes aside), and
 * every text field is at least 16px so iOS does not zoom the page on focus.
 */
async function expectTouchTargets(page: Page, selector: string): Promise<void> {
  const small = await page.evaluate((sel) => {
    const out: string[] = [];
    for (const root of document.querySelectorAll(sel)) {
      for (const el of root.querySelectorAll<HTMLElement>('button, select, input, textarea')) {
        const type = el.getAttribute('type');
        if (type === 'checkbox' || type === 'radio' || type === 'file') continue;
        // status lights in the header: 24px wide (WCAG 2.2 minimum), 44px tall (see ds.css)
        const isDot = el.classList.contains('ds-dot');
        if (el.classList.contains('sr-only')) continue;
        const b = el.getBoundingClientRect();
        if (b.width === 0 || b.height === 0) continue;
        const fs = Number.parseFloat(getComputedStyle(el).fontSize);
        if (el.tagName !== 'BUTTON' && fs < 16) {
          out.push(`${el.tagName} ${el.getAttribute('data-testid') ?? ''} font ${String(fs)}px`);
        }
        if ((isDot ? b.width < 23.5 : b.width < 43.5) || b.height < 43.5) {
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
  await expect(page.getByTestId('pos-scan-options')).toHaveCount(0);
  await expect(page.getByTestId('pos-phone-link')).toHaveCount(0);
  const scanner = page.getByRole('button', { name: 'Scan with camera', exact: true });
  await expect(scanner).toHaveText('Scan with camera');
  await scanner.click();
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500', { timeout: 15_000 });
  await expect(scanner).toBeFocused();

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
  // The sheet becomes visible while it is still moving into place.
  await expect(async () => {
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(Math.round(box.y + box.height)).toBe(vh);
      expect(box.x).toBeLessThanOrEqual(1);
    }
  }).toPass({ timeout: 2_000 });
  await expectTouchTargets(page, '[role="dialog"]');
  // Tab stays inside the sheet, forwards and backwards
  for (let i = 0; i < 40; i++) await page.keyboard.press('Tab');
  expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(
    true,
  );
  for (let i = 0; i < 40; i++) await page.keyboard.press('Shift+Tab');
  expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(
    true,
  );
  await shot(page, `${testInfo.project.name}-tender-sheet`);
  await dialog.getByTestId('complete-sale-btn').scrollIntoViewIfNeeded();
  await page.getByRole('button', { name: /^Cancel/ }).click();
  await expect(dialog).toBeHidden();

  // exact cash completes the sale
  await page.getByTestId('exact-cash-btn').click();
  await expect(page.getByTestId('pos-status-banner')).toContainText('UGX 26,000');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');
});

test('phone: Sell reads a saved barcode photo', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () =>
      Promise.reject(new DOMException('No test camera', 'NotFoundError'));
  });
  await openApp(page);
  await page.evaluate(async () => {
    await (
      window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> }
    ).__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
  await openShiftOnPos(page);

  const scanner = page.getByRole('button', { name: 'Scan with camera', exact: true });
  await scanner.tap();
  const dialog = page.getByRole('dialog', { name: 'Scan with camera' });
  await expect(dialog.getByTestId('camera-problem')).toContainText('No camera could be opened');
  const input = dialog.getByTestId('camera-file');
  await expect(input).toHaveAttribute('accept', 'image/*');
  // The phone project emulates touch in Chromium. iOS offers the library when capture is absent.
  await expect(input).not.toHaveAttribute('capture');
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    dialog.getByText('Use a photo instead', { exact: true }).tap(),
  ]);
  await chooser.setFiles({
    name: 'synthetic-barcode.png',
    mimeType: 'image/png',
    buffer: await barcodePhoto(PANADOL_CODE),
  });
  await expect(page.getByRole('button', { name: 'Panadol 500 mg', exact: true })).toBeVisible();
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await expect(dialog).toHaveCount(0);
  await expect(scanner).toBeFocused();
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
  // the blocking messages still show under the cards, and Post stays disabled until the line is ticked
  const panel = page.getByTestId('grn-validation-panel');
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('grn-post-btn')).toBeDisabled();
  const pbox = await panel.boundingBox();
  if (pbox) expect(pbox.x + pbox.width).toBeLessThanOrEqual(vw);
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
  // the whole message shows: the text is not cut off to one line with an ellipsis
  const text = banner.locator('.ds-expiry-text');
  expect(await text.evaluate((n) => n.scrollHeight <= n.clientHeight + 1)).toBe(true);
  expect(await text.evaluate((n) => n.scrollWidth <= n.clientWidth + 1)).toBe(true);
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

  // a real toast sits inside the screen, above the bottom bar
  await switchTo(page, OWNER.name, OWNER.pin);
  await goTo(page, 'nav-products');
  await page
    .getByTestId('catalogue-item')
    .filter({ hasText: 'Zendol' })
    .first()
    .getByTestId('item-more')
    .click();
  await page.getByTestId('item-make-barcode').click();
  const toast = page.locator('.ds-toast').first();
  await expect(toast).toBeVisible();
  const vw = page.viewportSize()?.width ?? 0;
  const tbox = await toast.boundingBox();
  expect(tbox).not.toBeNull();
  if (tbox) {
    expect(tbox.x).toBeGreaterThanOrEqual(0);
    expect(tbox.x + tbox.width).toBeLessThanOrEqual(vw);
    const barTop = (await page.locator('nav.ds-bottombar').boundingBox())?.y ?? 0;
    expect(tbox.y + tbox.height).toBeLessThanOrEqual(barTop);
  }
  await expectNoSidewaysScroll(page);
});

test('phone: 360px wide, the main screens keep their targets and do not scroll sideways', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await openApp(page);
  await page.evaluate(async () => {
    await (
      window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> }
    ).__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
  await openShiftOnPos(page);
  await page.getByTestId('pos-search-input').fill('pcm');
  await expect(page.getByTestId('pos-search-results').locator('li').first()).toBeVisible();
  await page.getByTestId('pos-search-input').press('Enter');
  await expectTouchTargets(page, '#root');
  await expectNoSidewaysScroll(page);
  await page.getByTestId('open-tender-btn').click();
  await expectTouchTargets(page, '[role="dialog"]');
  await expectNoSidewaysScroll(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Tender Payment' })).toHaveCount(0);
  await goTo(page, 'nav-receiving');
  await page.getByTestId('grn-add-line-btn').click();
  await expectTouchTargets(page, '#root');
  await expectNoSidewaysScroll(page);
  // batch and expiry fill the card width, so the expiry hint is not clipped
  const expiry = page.getByTestId('grn-line-expiry-0');
  expect(await expiry.evaluate((n) => n.scrollWidth <= n.clientWidth)).toBe(true);
  await goTo(page, 'nav-products');
  await expectTouchTargets(page, '#root');
  await expectNoSidewaysScroll(page);
});

test('tablet band 640-767px: the bottom bar stays, buttons keep their names and shortcut hints', async ({
  page,
}) => {
  for (const width of [640, 700, 767]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 640) {
      await openApp(page);
      await page.evaluate(async () => {
        await (
          window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> }
        ).__DAWA_TEST_SEED_POS__();
      });
      await waitForSearchReady(page);
      await openShiftOnPos(page);
      await page.getByTestId('pos-search-input').fill('pcm');
      await expect(page.getByTestId('pos-search-results').locator('li').first()).toBeVisible();
      await page.getByTestId('pos-search-input').press('Enter');
    }
    const tender = page.getByTestId('open-tender-btn');
    await expect.poll(() => tender.innerText()).toBe('Tender / Split (F8)');
    await expect(page.getByRole('button', { name: 'Tender / Split (F8)' })).toBeVisible();
    await expect
      .poll(async () => (await page.getByTestId('exact-cash-btn').innerText()).replace(/\s+/g, ' '))
      .toBe('Exact Cash (F9)');
    await expect
      .poll(async () => (await page.getByTestId('park-cart-btn').innerText()).replace(/\s+/g, ' '))
      .toBe('Park (F4)');
    await expectNoSidewaysScroll(page);
  }
  await goTo(page, 'nav-products');
  await expect(page.getByRole('button', { name: /Add product \(Alt\+N\)/ })).toBeVisible();
});

test('phone: the Alerts and Wholesale sub-tabs are whole pills inside their box', async ({
  page,
}) => {
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 800 });
    if (width === 360) await openApp(page);
    for (const dest of ['nav-alerts', 'nav-wholesale']) {
      await goTo(page, dest);
      const nav = page.locator('.ds-main nav.border-b');
      await expect(nav).toBeVisible();
      const box = await nav.boundingBox();
      expect(box).not.toBeNull();
      const buttons = nav.getByRole('button');
      const n = await buttons.count();
      expect(n).toBeGreaterThan(2);
      for (let i = 0; i < n; i++) {
        const b = await buttons.nth(i).boundingBox();
        expect(b).not.toBeNull();
        if (b && box) {
          expect(b.x).toBeGreaterThanOrEqual(box.x);
          expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width + 1);
          expect(b.height).toBeGreaterThanOrEqual(43.5);
        }
        // the label is not cut off inside its pill
        expect(await buttons.nth(i).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      }
      await expectNoSidewaysScroll(page);
    }
  }
});

test('phone: compact header, camera beside the search field, cart and Pay in view', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  await page.evaluate(async () => {
    await (
      window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> }
    ).__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
  await openShiftOnPos(page);
  await expect(page.getByTestId('expiry-banner-slot')).toHaveCount(0);

  // header: one row, 56-64px, every control on it inside the row
  const header = page.locator('header.ds-topbar');
  const hb = await header.boundingBox();
  expect(hb).not.toBeNull();
  if (hb) {
    expect(hb.height).toBeGreaterThanOrEqual(52);
    expect(hb.height).toBeLessThanOrEqual(64);
  }
  for (const id of [
    'nav-alerts',
    'session-switch',
    'session-lock',
    'backup-chip',
    'licence-pill',
  ]) {
    const b = await page.getByTestId(id).boundingBox();
    if (b && hb) {
      expect(b.y).toBeGreaterThanOrEqual(hb.y);
      expect(b.y + b.height).toBeLessThanOrEqual(hb.y + hb.height + 1);
    }
  }

  // the search field and the camera button share one row; the phone link and the USB hint are gone
  const search = await page.getByTestId('pos-search-input').boundingBox();
  const camera = await page.getByTestId('scan-camera-btn').boundingBox();
  expect(search).not.toBeNull();
  expect(camera).not.toBeNull();
  if (search && camera) {
    expect(Math.abs(search.y + search.height / 2 - (camera.y + camera.height / 2))).toBeLessThan(8);
    expect(camera.x).toBeGreaterThan(search.x + search.width - 1);
    expect(camera.height).toBeGreaterThanOrEqual(43.5);
  }
  await expect(page.getByTestId('pos-phone-link')).toBeHidden();
  // the USB hint is for screen readers only (clipped to a pixel), never shown on screen
  await expect(page.locator('#pos-scan-hint')).toHaveCount(1);
  const hint = await page.locator('#pos-scan-hint').boundingBox();
  expect(hint).not.toBeNull();
  if (hint) {
    expect(hint.width).toBeLessThanOrEqual(1);
    expect(hint.height).toBeLessThanOrEqual(1);
  }
  // every status dot in the header has a name (colour is never the only cue)
  const dots = page.locator('header.ds-topbar .ds-dot');
  const nDots = await dots.count();
  expect(nDots).toBeGreaterThan(0);
  for (let i = 0; i < nDots; i++) {
    expect(((await dots.nth(i).getAttribute('aria-label')) ?? '').length).toBeGreaterThan(2);
    expect(((await dots.nth(i).getAttribute('title')) ?? '').length).toBeGreaterThan(2);
  }
  await expect(page.getByTestId('shift-zreport-btn')).toHaveText(/Shift Open/);

  // an empty sale shows the cart total and Pay without scrolling, above the bottom bar
  const vh = page.viewportSize()?.height ?? 0;
  const bar = await page.locator('nav.ds-bottombar').boundingBox();
  const pay = await page.getByTestId('open-tender-btn').boundingBox();
  expect(pay).not.toBeNull();
  if (pay && bar) expect(pay.y + pay.height).toBeLessThanOrEqual(bar.y);
  expect(bar ? bar.y + bar.height : 0).toBeLessThanOrEqual(vh);

  // the bottom bar never covers the end of a screen: scroll down and the last content is above it
  for (const dest of ['nav-products', 'nav-receiving']) {
    await goTo(page, dest);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const b2 = await page.locator('nav.ds-bottombar').boundingBox();
    const last = await page.evaluate(() => {
      const els = [...document.querySelectorAll('.ds-main *')].filter(
        (e) => e.getBoundingClientRect().height > 0,
      );
      return Math.max(...els.map((e) => e.getBoundingClientRect().bottom));
    });
    if (b2) expect(last).toBeLessThanOrEqual(b2.y + 1);
  }
  await expectNoSidewaysScroll(page);
});

test('phone: a cart line expands from a real button, by keyboard, and a collapsed line still shows its unit and label', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  await page.evaluate(async () => {
    await (
      window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> }
    ).__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
  await openShiftOnPos(page);
  await page.getByTestId('pos-search-input').fill('pcm');
  await expect(page.getByTestId('pos-search-results').locator('li').first()).toBeVisible();
  await page.getByTestId('pos-search-input').press('Enter');

  const line = page.getByTestId('pos-cart-lines').locator('li').first();
  const toggle = line.locator('button.cl-name');
  // a real button with its state, controlling the options
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(await toggle.getAttribute('aria-controls')).toContain('cl-disc-0');
  // collapsed: the unit is in the meta row, the options are out of the way
  await expect(line.locator('.cl-meta')).toContainText(/Strip|Box|Tablet|Bottle|Pack/i);
  await expect(page.getByTestId('cart-line-discount')).toBeHidden();
  await expect(page.getByPlaceholder('Dose e.g. 1x3x5')).toBeHidden();

  // keyboard: focus the button and press Enter, then Escape-free toggle with Space
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('cart-line-discount')).toBeVisible();
  const dose = page.getByPlaceholder('Dose e.g. 1x3x5');
  await expect(dose).toBeVisible();
  await dose.fill('1x3x5');
  await page.getByTestId('warn-shake_well-0').click();
  await expect(page.getByTestId('warn-shake_well-0')).toHaveAttribute('aria-pressed', 'true');

  // collapse again with Space: the dose text and the warning are still on the line
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByPlaceholder('Dose e.g. 1x3x5')).toBeHidden();
  const summary = page.getByTestId('cart-line-summary-0');
  await expect(summary).toBeVisible();
  await expect(summary).toContainText(/Take/i);
  await expect(summary).toContainText('Shake well');
  await expectNoSidewaysScroll(page);
});

test('InfoTip: "?" opens its text, names what it controls, Escape closes it and focus returns', async ({
  page,
}) => {
  await openApp(page);
  await goTo(page, 'nav-products');
  const tip = page.getByRole('button', { name: 'About this screen' });
  await tip.focus();
  await page.keyboard.press('Enter');
  await expect(tip).toHaveAttribute('aria-expanded', 'true');
  const id = await tip.getAttribute('aria-controls');
  expect(id).toBeTruthy();
  await expect(page.locator(`[id="${id ?? ''}"]`)).toContainText('generics known');
  await page.keyboard.press('Escape');
  await expect(tip).toHaveAttribute('aria-expanded', 'false');
  await expect(tip).toBeFocused();
  // the unit note stays on screen
  await expect(page.getByTestId('products-price-hint')).toBeVisible();
});
