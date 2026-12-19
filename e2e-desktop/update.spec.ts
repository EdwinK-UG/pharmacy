import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { signIn } from '../e2e/auth-helpers.js';
import { activateThroughScreen } from '../e2e/licence-helpers.js';
import { goTo } from '../e2e/nav-helpers.js';
import { startSmoke } from './app.js';

/**
 * In-app update test (UPD1), on the installed desktop app. Version N is installed and used (an
 * owner, a product, a backup passphrase); a local feed offers N+1 (built and signed by the workflow
 * with a THROW-AWAY update key that this build trusts); the owner presses "Update now"; the app
 * makes a backup, downloads, verifies and installs N+1 by itself and restarts. Then the data must
 * still be there (same SQLite file, licence, settings), the version must be N+1, and a feed that
 * offers an OLDER version must be ignored.
 *
 * Environment (set by .github/workflows/desktop-update-test.yml):
 *   DAWA_DESKTOP_EXE       the installed version N
 *   DAWA_UPDATE_FEED_DIR   folder served at http://127.0.0.1:<port>/ (updates/default/latest.json ...)
 *   DAWA_UPDATE_PORT       the port the installed build was configured for (default 8099)
 *   DAWA_UPDATE_FROM / DAWA_UPDATE_TO   the two versions
 *   DAWA_DOWNLOAD_DIR is set by the test harness itself (backups land there).
 */
const FROM = process.env['DAWA_UPDATE_FROM'] ?? '';
const TO = process.env['DAWA_UPDATE_TO'] ?? '';
const FEED_DIR = process.env['DAWA_UPDATE_FEED_DIR'] ?? '';
const PORT = Number(process.env['DAWA_UPDATE_PORT'] ?? 8099);
const OWNER = { name: 'Olivia Owner', pin: '123456', password: 'owner-pass-1' } as const;
const PASS = 'a long backup passphrase';

const TYPES: Record<string, string> = {
  '.json': 'application/json',
  '.exe': 'application/octet-stream',
};

function serveFeed(dir: string, port: number): Promise<Server> {
  const root = resolve(dir);
  const server = createServer((req, res) => {
    const rel = normalize(decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/')).replace(
      /^([/\\])+/,
      '',
    );
    const file = resolve(root, rel);
    if (!file.startsWith(root) || !existsSync(file)) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => ok(server));
  });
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
  await goTo(page, 'nav-products');
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill('Panadol');
  await page.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await page.getByTestId('qa-strength').fill('500');
  await page.getByTestId('qa-price').fill('2500');
  await page.getByTestId('qa-barcode').fill('6161100123456');
  await page.getByTestId('qa-submit').click();
  await expect(page.getByTestId('catalogue-list')).toContainText('Panadol');
}

async function productIsThere(page: Page): Promise<void> {
  await page.getByTestId('nav-retail-pos').click();
  const search = page.getByTestId('pos-search-input');
  await expect(async () => {
    await search.fill('pana');
    await expect(page.getByTestId('pos-search-results')).toContainText('Panadol', {
      timeout: 1_500,
    });
  }).toPass({ timeout: 60_000 });
}

test('in-app update: N to N+1 keeps the data, and a downgrade is refused', async () => {
  test.skip(
    !FROM || !TO || !FEED_DIR,
    'Needs DAWA_UPDATE_FROM, DAWA_UPDATE_TO and DAWA_UPDATE_FEED_DIR',
  );
  const server = await serveFeed(FEED_DIR, PORT);
  const downloads = process.env['DAWA_DOWNLOAD_DIR'];
  const smoke = await startSmoke();
  try {
    let page = smoke.page;
    await test.step(`install and use version ${FROM}`, async () => {
      await expect(page.getByTestId('activation-screen')).toBeVisible({ timeout: 60_000 });
      await activateThroughScreen(page);
      await createOwner(page);
      await addProduct(page);
      await goTo(page, 'nav-backup');
      await page.getByTestId('bk-pass').fill(PASS);
      await page.getByTestId('bk-pass2').fill(PASS);
      await page.getByTestId('bk-create-keys').click();
      await page.getByTestId('recovery-saved').check();
      await page.getByTestId('recovery-continue').click();
    });

    await test.step('the Updates screen offers the new version with its notes', async () => {
      await goTo(page, 'nav-licence');
      await expect(page.getByTestId('update-panel')).toBeVisible();
      await expect(page.getByTestId('update-current-version')).toHaveText(FROM);
      await page.getByTestId('update-check').click();
      await expect(page.getByTestId('update-found')).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTestId('update-new-version')).toHaveText(TO);
      await expect(page.getByTestId('update-notes')).not.toBeEmpty();
    });

    await test.step('Update now: backup first, then the app updates and restarts by itself', async () => {
      const before = new Set(downloads && existsSync(downloads) ? readdirSync(downloads) : []);
      await page.getByTestId('update-now').click();
      await page.getByTestId('update-confirm').click();
      // The backup file is written BEFORE the download starts.
      await expect
        .poll(
          () =>
            (downloads && existsSync(downloads) ? readdirSync(downloads) : []).filter(
              (f) => !before.has(f) && /^dawa-backup-.*\.dawabak$/.test(f),
            ).length,
          { timeout: 120_000 },
        )
        .toBeGreaterThan(0);
      page = await smoke.reattach();
    });

    await test.step(`the new version ${TO} opens with the same data and licence`, async () => {
      // Not the activation screen: the licence survived. Sign in with the same owner and PIN.
      await expect(page.getByTestId('activation-screen')).toHaveCount(0, { timeout: 5_000 });
      await signIn(page, OWNER.name, OWNER.pin);
      await expect(page.getByTestId('session-user')).toHaveText(OWNER.name, { timeout: 60_000 });
      await productIsThere(page);
      await goTo(page, 'nav-licence');
      await expect(page.getByTestId('licence-status-message')).toHaveAttribute(
        'data-state',
        /^active$/,
      );
      await expect(page.getByTestId('update-current-version')).toHaveText(TO);
    });

    await test.step('a feed that offers an OLDER version is ignored (no downgrade)', async () => {
      const feedFile = join(FEED_DIR, 'updates', 'default', 'latest.json');
      const feed = JSON.parse(readFileSync(feedFile, 'utf8')) as { version: string };
      feed.version = FROM;
      mkdirSync(join(FEED_DIR, 'updates', 'default'), { recursive: true });
      writeFileSync(feedFile, JSON.stringify(feed));
      await page.getByTestId('update-check').click();
      await expect(page.getByTestId('update-uptodate')).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTestId('update-found')).toHaveCount(0);
    });
  } catch (error) {
    try {
      mkdirSync('test-results', { recursive: true });
      await smoke.page.screenshot({ path: 'test-results/update-failure.png', timeout: 15_000 });
      writeFileSync(
        'test-results/update-failure.txt',
        `${smoke.page.url()}\n\n${await smoke.page.locator('body').innerText({ timeout: 5_000 })}`,
      );
    } catch {
      // the window may be gone
    }
    throw error;
  } finally {
    await smoke.close();
    server.close();
  }
});
