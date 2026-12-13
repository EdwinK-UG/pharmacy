import { goTo } from '../e2e/nav-helpers.js';
import { expect, test, type Page } from '@playwright/test';

/**
 * ADR-016, against a real TEST build (preview): the persistent banner, a built-in licence that sells
 * with no activation step, "TEST — NOT FOR SALE" on every receipt, label and export, and the
 * "Load sample data" button.
 */
const STAMP = 'TEST — NOT FOR SALE';
const OWNER = { name: 'Olivia Owner', pin: '123456', password: 'owner-pass-1' };

interface Captured {
  kind: 'receipt' | 'label';
  html: string;
}

async function firstRun(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const cheap = { N: 1024, r: 8, p: 1 };
    (window as unknown as { __DAWA_TEST_HASH_COSTS__?: unknown }).__DAWA_TEST_HASH_COSTS__ = {
      pin: cheap,
      password: cheap,
    };
    if (!window.sessionStorage.getItem('dawa-e2e-print-init')) {
      window.localStorage.setItem('dawa.print.capture', 'html');
      window.localStorage.setItem(
        'dawa.print.settings.v1',
        JSON.stringify({ labelSize: '50x30', dispenserInitials: 'EK' }),
      );
      window.sessionStorage.setItem('dawa-e2e-print-init', '1');
    }
  });
  await page.goto('/');
  // No activation screen: the built-in test licence is installed for this device, so the first
  // thing asked is the licence agreement.
  await expect(page.getByTestId('activation-request-code')).toHaveCount(0);
  await page.getByTestId('eula-agree').check();
  await page.getByTestId('eula-name').fill(OWNER.name);
  await page.getByTestId('eula-accept').click();
  await page.getByTestId('fr-name').fill(OWNER.name);
  await page.getByTestId('fr-password').fill(OWNER.password);
  await page.getByTestId('fr-password2').fill(OWNER.password);
  await page.getByTestId('fr-pin').fill(OWNER.pin);
  await page.getByTestId('fr-pin2').fill(OWNER.pin);
  await page.getByTestId('fr-submit').click();
  await expect(page.getByTestId('session-user')).toHaveText(OWNER.name, { timeout: 30_000 });
}

test('a test build: banner, built-in test licence, stamped receipt and label, stamped export, sample data', async ({
  page,
}) => {
  test.setTimeout(420_000);
  await firstRun(page);

  // 1. The persistent banner (on every screen, including the first-run ones).
  const banner = page.getByTestId('test-build-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('TEST BUILD');
  await expect(banner).toContainText(STAMP);
  await expect(banner).toHaveAttribute('data-env', 'preview');

  // 2. The built-in licence is active and names the test pharmacy.
  await goTo(page, 'nav-licence');
  await expect(page.getByTestId('licence-legal-name')).toHaveText('DawaTill Test Pharmacy');
  await expect(page.getByTestId('licence-id')).toHaveText('lic_TESTBUILD0001');
  await expect(page.getByTestId('licence-status-message')).toHaveAttribute('data-state', 'active');

  // 3. A data export carries the stamp in its name and metadata.
  const download = page.waitForEvent('download');
  await page.getByTestId('export-data').click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^TEST-dawa-data-export-/);
  const text = await (
    await import('node:fs/promises')
  ).readFile((await file.path()) as string, 'utf8');
  expect(JSON.parse(text).meta.testStamp).toBe(STAMP);

  // 4. Selling works at once; the receipt and the label carry the stamp.
  await page.getByTestId('nav-retail-pos').click();
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('__DAWA_TEST_SEED_POS__ not available');
    await win.__DAWA_TEST_SEED_POS__();
  });
  const search = page.getByTestId('pos-search-input');
  await expect(async () => {
    await search.fill('amox');
    await expect(page.getByTestId('pos-search-results')).toContainText('Amoxyl', { timeout: 2000 });
  }).toPass({ timeout: 30_000 });
  await search.focus();
  await page.keyboard.press('Enter');
  await page.getByPlaceholder('Dose e.g. 1x3x5').fill('1x3x5');
  await search.focus();
  await page.keyboard.press('F9');
  await expect(page.getByTestId('print-status')).toContainText('printed');
  await expect(page.getByTestId('print-status-labels')).toContainText('printed');
  const printed = await page.evaluate(
    () => (window as unknown as { __dawaPrinted?: Captured[] }).__dawaPrinted ?? [],
  );
  const receipt = printed.find((c) => c.kind === 'receipt')?.html ?? '';
  const label = printed.find((c) => c.kind === 'label')?.html ?? '';
  expect(receipt).toContain(STAMP);
  expect(receipt).toContain('DawaTill Test Pharmacy'.toUpperCase());
  expect(label).toContain('data-field="test-stamp"');
  expect(label).toContain(STAMP);

  // 5. Load sample data (the modest default), once.
  await page.getByTestId('nav-products').click();
  const panel = page.getByTestId('sample-data-panel');
  await panel.scrollIntoViewIfNeeded();
  await page.getByTestId('load-sample-data').click();
  await expect(page.getByTestId('sample-data-message')).toContainText(/Loaded [\d]{4} products/, {
    timeout: 240_000,
  });
  await expect(page.getByTestId('load-sample-data')).toBeDisabled();

  // The products are real register products (not invented brands), with in-store barcodes only.
  await page.getByTestId('products-search').fill('paracetamol');
  const list = page.getByTestId('catalogue-list');
  await expect(page.getByTestId('catalogue-item').first()).toBeVisible();
  await expect(list).not.toContainText(/Kampa[A-Z]|Medparacetamol/);
});

test('Load sample data: the whole register, Panadol Extra found on Sell, and the measured numbers', async ({
  page,
}) => {
  test.setTimeout(420_000);
  await firstRun(page);
  await page.getByTestId('nav-products').click();
  await page.getByTestId('load-sample-data').scrollIntoViewIfNeeded();
  const t0 = Date.now();
  await page.getByTestId('load-sample-data').click();
  await expect(page.getByTestId('sample-data-message')).toContainText(/Loaded \d+ products/, {
    timeout: 300_000,
  });
  const loadMs = Date.now() - t0;
  const text = (await page.getByTestId('sample-data-message').textContent()) ?? '';
  const products = Number(/Loaded (\d+) products/.exec(text)?.[1]);
  expect(products).toBeGreaterThan(5000); // every usable dictionary entry plus the non-drug items

  // OPFS size (the database file and its journal).
  const opfsBytes = await page.evaluate(async () => {
    const walk = async (dir: FileSystemDirectoryHandle): Promise<number> => {
      let n = 0;
      for await (const [, h] of (
        dir as unknown as { entries: () => AsyncIterable<[string, FileSystemHandle]> }
      ).entries()) {
        if (h.kind === 'file') n += (await (h as FileSystemFileHandle).getFile()).size;
        else n += await walk(h as FileSystemDirectoryHandle);
      }
      return n;
    };
    return walk(await navigator.storage.getDirectory());
  });

  // Sell: the owner's example, and search latency with the full set (unthrottled and 4x CPU).
  await page.getByTestId('nav-retail-pos').click();
  const search = page.getByTestId('pos-search-input');
  await expect(async () => {
    await search.fill('pcm');
    await expect(page.getByTestId('pos-search-results').locator('li').first()).toBeVisible({
      timeout: 1000,
    });
  }).toPass({ timeout: 60_000 });
  const timeSearch = async (term: string): Promise<number[]> => {
    const out: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      await search.fill('');
      const t = await page.evaluate(
        (q) =>
          new Promise<number>((resolve) => {
            const input = document.querySelector(
              '[data-testid="pos-search-input"]',
            ) as HTMLInputElement;
            const list = document.querySelector(
              '[data-testid="pos-search-results"]',
            ) as HTMLElement;
            const start = performance.now();
            const obs = new MutationObserver(() => {
              if (list.querySelector('li')) {
                obs.disconnect();
                resolve(performance.now() - start);
              }
            });
            obs.observe(list, { childList: true, subtree: true });
            const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            set?.call(input, q);
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }),
        term,
      );
      out.push(t);
    }
    return out.sort((a, b) => a - b);
  };
  const plain = await timeSearch('amox');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const throttled = await timeSearch('amox');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const p95 = (xs: number[]) => xs[Math.min(xs.length - 1, Math.ceil(xs.length * 0.95) - 1)] ?? 0;
  console.log(
    `SAMPLE-DATA NUMBERS: products=${String(products)} loadMs=${String(loadMs)} opfsMB=${(opfsBytes / 1e6).toFixed(1)} searchP95ms=${p95(plain).toFixed(0)} searchP95At4xMs=${p95(throttled).toFixed(0)}`,
  );
  expect(p95(throttled)).toBeLessThan(50); // PLAN §4.1: search p95 < 50 ms (main thread at 4x)

  // The product owner's example: Panadol Extra is in the sample set and sellable.
  await search.fill('panadol extra');
  await expect(page.getByTestId('pos-search-results')).toContainText('Panadol Extra');
});

test('Erase practice data: needs the typed word, wipes this browser, and lands on the first-run screen', async ({
  page,
}) => {
  await firstRun(page);
  // Something to lose: a product the owner made.
  await page.getByTestId('nav-products').click();
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill('Practice Tabs');
  await page.getByTestId('qa-price').fill('1500');
  await page.getByTestId('qa-submit').click();
  await page.getByTestId('products-search').fill('Practice Tabs');
  await expect(page.getByTestId('catalogue-item').first()).toContainText('Practice Tabs');

  await page.getByTestId('erase-practice-data').scrollIntoViewIfNeeded();
  await page.getByTestId('erase-practice-data').click();
  await expect(page.getByTestId('erase-practice-go')).toBeDisabled(); // nothing typed yet
  await page.getByTestId('erase-practice-input').fill('erase me');
  await expect(page.getByTestId('erase-practice-go')).toBeDisabled(); // wrong word
  await page.getByTestId('erase-practice-input').fill('ERASE');
  await page.getByTestId('erase-practice-go').click();

  // Back at the very first screen (the licence agreement; this build has a built-in licence).
  await expect(page.getByTestId('eula-agree')).toBeVisible({ timeout: 60_000 });
  const left = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const files: string[] = [];
    for await (const name of (root as unknown as { keys: () => AsyncIterable<string> }).keys()) {
      files.push(name);
    }
    return { files, pending: window.localStorage.getItem('dawa.test.erase.pending') };
  });
  // The pending note is gone, so the next start does not erase again.
  expect(left.pending).toBeNull();
  // And the new owner starts from an empty catalogue.
  await page.getByTestId('eula-agree').check();
  await page.getByTestId('eula-name').fill(OWNER.name);
  await page.getByTestId('eula-accept').click();
  await page.getByTestId('fr-name').fill(OWNER.name);
  await page.getByTestId('fr-password').fill(OWNER.password);
  await page.getByTestId('fr-password2').fill(OWNER.password);
  await page.getByTestId('fr-pin').fill(OWNER.pin);
  await page.getByTestId('fr-pin2').fill(OWNER.pin);
  await page.getByTestId('fr-submit').click();
  await expect(page.getByTestId('session-user')).toHaveText(OWNER.name, { timeout: 30_000 });
  await page.getByTestId('nav-products').click();
  await page.getByTestId('products-search').fill('Practice Tabs');
  await expect(page.getByTestId('products-empty')).toBeVisible();
});

test('a test build still rejects a licence that is not signed by its (test) key', async ({
  page,
}) => {
  await firstRun(page);
  await goTo(page, 'nav-licence');
  await page.getByTestId('licence-input').fill('{"not":"a licence"}');
  await page.getByTestId('licence-install').click();
  await expect(page.getByTestId('licence-error')).toBeVisible();
});

/** The strip is the topmost thing at its own position, so nothing (a lock screen, a dialog) covers it. */
async function stripIsOnTop(page: import('@playwright/test').Page): Promise<boolean> {
  return page.evaluate(() => {
    const strip = document.querySelector('[data-testid="test-build-banner"]');
    if (!strip) return false;
    const r = strip.getBoundingClientRect();
    if (r.height < 10 || r.bottom <= 0) return false;
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!top?.closest('[data-testid="test-build-banner"]');
  });
}

test('the TEST strip stays on top of the licence, sign-in and lock screens', async ({ page }) => {
  await page.addInitScript(() => {
    const cheap = { N: 1024, r: 8, p: 1 };
    (window as unknown as { __DAWA_TEST_HASH_COSTS__?: unknown }).__DAWA_TEST_HASH_COSTS__ = {
      pin: cheap,
      password: cheap,
    };
  });
  await page.goto('/');
  // licence agreement screen
  await expect(page.getByTestId('eula-agree')).toBeVisible();
  expect(await stripIsOnTop(page)).toBe(true);
  await page.getByTestId('eula-agree').check();
  await page.getByTestId('eula-name').fill(OWNER.name);
  await page.getByTestId('eula-accept').click();
  // first-run screen
  await expect(page.getByTestId('fr-name')).toBeVisible();
  expect(await stripIsOnTop(page)).toBe(true);
  await page.getByTestId('fr-name').fill(OWNER.name);
  await page.getByTestId('fr-password').fill(OWNER.password);
  await page.getByTestId('fr-password2').fill(OWNER.password);
  await page.getByTestId('fr-pin').fill(OWNER.pin);
  await page.getByTestId('fr-pin2').fill(OWNER.pin);
  await page.getByTestId('fr-submit').click();
  await expect(page.getByTestId('session-user')).toHaveText(OWNER.name, { timeout: 30_000 });
  expect(await stripIsOnTop(page)).toBe(true);
  // lock screen (a full-screen overlay at z-100)
  await page.getByTestId('session-lock').click();
  await expect(page.getByTestId('login-pin')).toBeVisible();
  expect(await stripIsOnTop(page)).toBe(true);
});
