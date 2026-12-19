import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { openShiftOnPos } from '../e2e/auth-helpers.js';
import { activateThroughScreen, issueForRequest } from '../e2e/licence-helpers.js';
import { goTo } from '../e2e/nav-helpers.js';
import { startSmoke, type Smoke } from './app.js';

/**
 * The DawaTill desktop smoke test (final review B, MUST 2): the built app, installed from the real
 * installer, goes through the day a pilot pharmacy will have, driven like a person at the screen:
 *
 *   first run -> activation with a test licence -> owner -> a product and stock -> an open shift
 *   -> a sale (receipt printed straight to a printer) -> an Excel export -> a capture-kit export
 *   -> a backup to a file -> window.print -> a brand-new PC -> restore from that file.
 *
 * The things that only fail inside WebView2 are checked on purpose: downloads (the shell saves the
 * file itself, no dialog), RAW printing through the Windows spooler (to a test printer whose port
 * is a file), the Google sign-in opener, and `window.print()`.
 *
 * Environment: DAWA_DESKTOP_EXE (installed app) or DAWA_SMOKE_URL (dry run in Chromium), and for
 * the desktop run DAWA_RAW_PRINT_FILE + DAWA_RAW_PRINTER (the test printer set up by the workflow).
 */

const OWNER = { name: 'Olivia Owner', pin: '123456', password: 'owner-pass-1' } as const;
const PASS = 'a long backup passphrase';
const NEW_OWNER = { pin: '778899', password: 'brand-new-pass-9' } as const;
const PRINTER = process.env['DAWA_RAW_PRINTER'] ?? '';
const PRINT_FILE = process.env['DAWA_RAW_PRINT_FILE'] ?? '';

const step = (name: string, body: () => Promise<void>) => test.step(name, body);

/** What the test printer's port file holds now (the spooler writes each RAW job there). */
function rawPrinted(): string {
  if (!PRINT_FILE) return '';
  try {
    return readFileSync(PRINT_FILE, 'latin1');
  } catch {
    return '';
  }
}

/** Chooses the test printer for receipts and labels in Print setup (desktop app only). */
async function chooseRawPrinters(page: Page): Promise<void> {
  await page.getByTestId('pos-more-btn').click(); // Print setup sits behind "…" on Sell (UI1)
  await page.getByTestId('print-setup-btn').click();
  await expect(page.getByTestId('direct-print-setup')).toBeVisible();
  // the shell lists the installed printers: the test printer must be among them
  await expect(
    page.getByTestId('print-receipt-printer').locator('option', { hasText: PRINTER }),
  ).toHaveCount(1);
  await page.getByTestId('print-receipt-printer').selectOption(PRINTER);
  await page.getByTestId('print-label-printer').selectOption(PRINTER);
  await page.getByTestId('print-label-language').selectOption('tspl');
  await page.getByTestId('print-label-size').selectOption('50x30');
}

async function sellPanadol(page: Page): Promise<void> {
  await page.getByTestId('nav-retail-pos').click();
  await openShiftOnPos(page); // a sale needs an open shift on this till
  const search = page.getByTestId('pos-search-input');
  await expect(async () => {
    await search.fill('pana');
    await expect(page.getByTestId('pos-search-results')).toContainText('Panadol', {
      timeout: 1_500,
    });
  }).toPass({ timeout: 30_000 });
  await search.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await page.keyboard.press('F9');
  await expect(page.getByTestId('pos-status-banner')).toContainText('completed');
}

async function createOwner(page: Page): Promise<void> {
  await page.getByTestId('fr-name').fill(OWNER.name);
  await page.getByTestId('fr-password').fill(OWNER.password);
  await page.getByTestId('fr-password2').fill(OWNER.password);
  await page.getByTestId('fr-pin').fill(OWNER.pin);
  await page.getByTestId('fr-pin2').fill(OWNER.pin);
  await page.getByTestId('fr-submit').click();
  await expect(page.getByTestId('session-user')).toHaveText(OWNER.name, { timeout: 60_000 });
}

async function addProduct(page: Page): Promise<void> {
  await goTo(page, 'nav-products'); // the catalogue and Add product live on Products (UI1)
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill('Panadol');
  await page.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await page.getByTestId('qa-strength').fill('500');
  await page.getByTestId('qa-price').fill('2500');
  await page.getByTestId('qa-barcode').fill('6161100123456');
  await page.getByTestId('qa-submit').click();
  await expect(page.getByTestId('catalogue-list')).toContainText('Panadol');
}

/** Receives 100 tablets in a batch through the GRN screen, exporting the capture bundle on the way. */
async function receiveStock(page: Page, smoke: Smoke): Promise<void> {
  await page.getByTestId('nav-receiving').click();
  await expect(page.getByTestId('receiving-view')).toBeVisible();
  await page.getByTestId('grn-new-supplier-toggle').click();
  await page.getByTestId('grn-new-supplier-name').fill('Kampala Pharma Distributors');
  await page.getByTestId('grn-new-supplier-save').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Kampala Pharma Distributors');
  await page.getByTestId('grn-invoice-no').fill('INV-SMOKE-1');
  await page.getByTestId('grn-add-line-btn').click();
  const line = page.getByTestId('grn-line-0');
  const product = page.getByTestId('grn-line-product-0');
  const productId = await product
    .locator('option', { hasText: 'Panadol' })
    .first()
    .getAttribute('value');
  await product.selectOption(productId ?? '');
  await page.getByTestId('grn-line-batch-0').fill('PCM-SMOKE');
  await page.getByTestId('grn-line-expiry-0').fill('2028-12-31');
  const numbers = line.locator('input[type="number"]');
  await numbers.nth(0).fill('100'); // invoiced (received follows)
  await numbers.nth(3).fill('200'); // unit cost
  await page.getByTestId('grn-line-verify-0').check();
  await expect(page.getByTestId('grn-post-btn')).toBeEnabled();

  // The capture kit: with the consent box ticked, the bundle is saved as a file.
  await page.getByTestId('capture-kit').locator('summary').click(); // collapsed under "Advanced" (UI1)
  await page.getByTestId('capture-kit-consent').check();
  const bundle = await smoke.expectFile(
    () => page.getByTestId('capture-kit-export-btn').click(),
    /^capture-INV-SMOKE-1\.json$/,
  );
  const parsed = JSON.parse(readFileSync(bundle.path, 'utf8')) as Record<string, unknown>;
  expect(JSON.stringify(parsed)).toContain('INV-SMOKE-1');
  await expect(page.getByTestId('grn-status-banner')).toContainText('Exported consented');
  if (smoke.mode === 'desktop') {
    await expect(page.getByTestId('grn-status-banner')).toContainText('saved to');
  }

  await page.getByTestId('grn-post-btn').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Posted GRN-');
}

test('DawaTill desktop: first run to restore, on the built app', async () => {
  const smoke = await startSmoke();
  const desktop = smoke.mode === 'desktop';
  try {
    let page = smoke.page;
    await step('the window opens on the activation screen with the product name', async () => {
      await expect(page.getByTestId('activation-screen')).toBeVisible({ timeout: 60_000 });
      await expect(page).toHaveTitle(/DawaTill/);
    });

    let licence!: Awaited<ReturnType<typeof activateThroughScreen>>;
    await step('activation with a test licence, the agreement, and the owner', async () => {
      licence = await activateThroughScreen(page);
      await createOwner(page);
    });

    await step(
      'a product, then stock through the receiving screen (capture-kit export)',
      async () => {
        await addProduct(page);
        await receiveStock(page, smoke);
      },
    );

    if (desktop && PRINTER) {
      await step(
        'direct printing: the shell lists the test printer, test receipt and label reach it as RAW bytes',
        async () => {
          await page.getByTestId('nav-retail-pos').click();
          await chooseRawPrinters(page);
          await page.getByTestId('print-test-receipt').click();
          await expect(page.getByTestId('print-test-result')).toContainText('Sent a test receipt');
          await expect.poll(rawPrinted, { timeout: 30_000 }).toContain('Test print');
          expect(rawPrinted().startsWith('\x1b@')).toBe(true); // ESC @, untouched by any driver
          await page.getByTestId('print-test-label').click();
          await expect.poll(rawPrinted, { timeout: 30_000 }).toContain('SIZE 50 mm,30 mm');
          expect(rawPrinted()).toContain('DawaTill test label');
          // a printer that does not exist: the message says so, and nothing is half-printed
          await page.getByTestId('print-receipt-printer').evaluate((el) => {
            const select = el as HTMLSelectElement;
            select.add(new Option('No Such Printer', 'No Such Printer'));
          });
          await page.getByTestId('print-receipt-printer').selectOption('No Such Printer');
          await page.getByTestId('print-test-receipt').click();
          await expect(page.getByTestId('print-test-result')).toContainText('was not found');
          await page.getByTestId('print-receipt-printer').selectOption(PRINTER);
        },
      );
    }

    await step('a sale (receipt straight to the printer when one is set)', async () => {
      await sellPanadol(page);
      if (desktop && PRINTER) {
        await expect.poll(rawPrinted, { timeout: 30_000 }).toContain('Panadol');
        expect(rawPrinted()).toContain('2,500');
        // the browser print dialog was NOT used: no fallback note
        await expect(page.getByTestId('print-fallback-note')).toHaveCount(0);
      }
    });

    await step('an Excel export is saved as a file', async () => {
      await goTo(page, 'nav-reports');
      await page.getByTestId('rpt-pick-sales').click();
      await expect(page.getByTestId('rpt-doc')).toContainText('2,500');
      const xlsx = await smoke.expectFile(
        () => page.getByTestId('rpt-export-xlsx').click(),
        /^sales-.*\.xlsx$/,
      );
      const bytes = readFileSync(xlsx.path);
      expect([bytes[0], bytes[1]]).toEqual([0x50, 0x4b]); // a zip: a real workbook
      expect(bytes.length).toBeGreaterThan(2_000);
      if (desktop) await expect(page.getByTestId('rpt-notice')).toContainText('saved to');
    });

    let backupFile = '';
    let opCountText = '';
    await step('a backup to a file (passphrase, recovery key, encrypted .dawabak)', async () => {
      await goTo(page, 'nav-backup');
      await page.getByTestId('bk-pass').fill(PASS);
      await page.getByTestId('bk-pass2').fill(PASS);
      await page.getByTestId('bk-create-keys').click();
      await expect(page.getByTestId('recovery-key-step')).toBeVisible();
      const rows = await page.getByTestId('recovery-words').locator('li').allTextContents();
      expect(rows).toHaveLength(24);
      await page.getByTestId('recovery-saved').check();
      await page.getByTestId('recovery-continue').click();
      const backup = await smoke.expectFile(
        () => page.getByTestId('backup-now').click(),
        /^dawa-backup-.*\.dawabak$/,
      );
      backupFile = backup.path;
      const bytes = readFileSync(backup.path);
      expect(bytes.subarray(0, 8).toString('latin1')).toBe('DAWABAK1');
      const text = bytes.toString('latin1');
      for (const secret of ['Panadol', 'Olivia', 'scrypt$', 'sale.completed']) {
        expect(text).not.toContain(secret); // encrypted: nothing readable
      }
      await expect(page.getByTestId('backup-note')).toContainText('Saved dawa-backup-');
      if (desktop)
        await expect(page.getByTestId('backup-note')).toHaveText(
          /Saved dawa-backup-\S+ to [A-Za-z]:\\/,
        );
      opCountText = (await page.getByTestId('backup-note').textContent()) ?? '';
    });

    await step('the Google sign-in opener is allowed for Google only', async () => {
      if (!desktop) return;
      const verdict = await page.evaluate(async () => {
        const invoke = (
          window as unknown as {
            __TAURI_INTERNALS__: { invoke: (c: string, a: unknown) => Promise<unknown> };
          }
        ).__TAURI_INTERNALS__.invoke;
        const tryOpen = async (url: string): Promise<string> => {
          try {
            await invoke('plugin:opener|open_url', { url });
            return 'allowed';
          } catch (e) {
            return `refused: ${String(e)}`;
          }
        };
        return {
          other: await tryOpen('https://example.com/'),
          google: await tryOpen('https://accounts.google.com/o/oauth2/v2/auth?x=1'),
        };
      });
      expect(verdict.other).toMatch(/^refused/);
      expect(verdict.google, 'the Google sign-in page must be openable').not.toMatch(
        /not allowed|denied|scope|forbidden/i,
      );
    });

    await step(
      'window.print() inside WebView2 (observed, never fatal: a print dialog may wait for a person)',
      async () => {
        const outcome = await Promise.race([
          page
            .evaluate(() => {
              try {
                if (typeof window.print !== 'function') return 'window.print is missing';
                window.print();
                return 'returned';
              } catch (e) {
                return `threw: ${String(e)}`;
              }
            })
            .catch((e: unknown) => `evaluate failed: ${String(e)}`),
          new Promise<string>((r) =>
            setTimeout(() => r('did not return within 20 s (a print dialog is waiting)'), 20_000),
          ),
        ]);
        test.info().annotations.push({ type: 'window.print', description: outcome });
        console.log(`[WINDOW_PRINT] ${outcome}`);
        expect(outcome).not.toMatch(/missing|threw/);
      },
    );

    // ---- a brand-new PC: wipe everything, install again, restore from the file -------------------
    page = await smoke.restartFresh();
    await step('restore on a fresh install from the backup file', async () => {
      await expect(page.getByTestId('activation-screen')).toBeVisible({ timeout: 60_000 });
      await page.getByTestId('restore-from-backup-open').click();
      await page.getByTestId('restore-file-input').setInputFiles(backupFile);
      await page.getByTestId('restore-pass').fill(PASS);
      await page.getByTestId('restore-run').click();
      await expect(page.getByTestId('restore-done')).toBeVisible({ timeout: 120_000 });
      const restored = Number(await page.getByTestId('restore-op-count').textContent());
      expect(restored).toBeGreaterThan(5);
      const fromNote = /\((\d+) records/.exec(opCountText)?.[1];
      expect(String(restored)).toBe(fromNote);
      await page.getByTestId('restore-continue').click();

      await expect(page.getByTestId('restore-credentials')).toBeVisible();
      await page.getByTestId('rc-pass').fill(PASS);
      await page.getByTestId('rc-prove').click();
      await page.getByTestId('rc-password').fill(NEW_OWNER.password);
      await page.getByTestId('rc-password2').fill(NEW_OWNER.password);
      await page.getByTestId('rc-pin').fill(NEW_OWNER.pin);
      await page.getByTestId('rc-pin2').fill(NEW_OWNER.pin);
      await page.getByTestId('rc-save').click();

      // the licence is bound to the old PC: the owner installs it again for this one
      await expect(page.getByTestId('recovery-screen')).toBeVisible();
      const request = await page.getByTestId('activation-request-code').inputValue();
      const reissued = issueForRequest(request, { licenceId: licence.licenceId });
      await page.getByTestId('licence-input').fill(JSON.stringify(reissued));
      await page.getByTestId('licence-install').click();
      await expect(page.getByTestId('session-user')).toHaveText(OWNER.name, { timeout: 60_000 });

      // the data is back: the product, and today's sale in the reports
      await page.getByTestId('nav-retail-pos').click();
      const search = page.getByTestId('pos-search-input');
      await expect(async () => {
        await search.fill('pana');
        await expect(page.getByTestId('pos-search-results')).toContainText('Panadol', {
          timeout: 1_500,
        });
      }).toPass({ timeout: 30_000 });
      await goTo(page, 'nav-reports');
      await page.getByTestId('rpt-pick-sales').click();
      await expect(page.getByTestId('rpt-doc')).toContainText('2,500');
    });
  } catch (error) {
    // The window at the moment of failure goes into the report artifact.
    try {
      mkdirSync('test-results', { recursive: true });
      await smoke.page.screenshot({ path: 'test-results/smoke-failure.png', timeout: 15_000 });
      const text = await smoke.page.locator('body').innerText({ timeout: 5_000 });
      writeFileSync('test-results/smoke-failure.txt', `${smoke.page.url()}\n\n${text}`);
    } catch {
      // the window may be gone; the original error is what matters
    }
    throw error;
  } finally {
    await smoke.close();
  }
});
