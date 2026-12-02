#!/usr/bin/env node
/**
 * Captures the product screenshots used on the marketing site from the public DEMO build of the web
 * app (DAWA_ENV=demo: "Demo Pharmacy, Kampala", the DEMO strip, sample data with real NDA product
 * names and made-up prices and stock, loaded automatically). A TEST build (DAWA_ENV=staging) also
 * works: the script then presses "Load sample data" itself.
 *
 *   DAWA_ENV=demo DAWA_PAGES_BUILD=1 pnpm --filter @dawa/web... build
 *   pnpm --filter @dawa/web exec vite preview --port 4174 --strictPort &
 *   pnpm --filter @dawa/site screenshots          (BASE_URL, OUT_DIR, RAW=1 to keep full frames)
 *
 * The app's DEMO/TEST markings are never edited out: every shot keeps the strip at the top.
 * Output: WebP files in apps/site/public/img with explicit sizes in the page markup.
 */
/* global window */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
const base = process.env.BASE_URL ?? 'http://127.0.0.1:4174';
const out = resolve(here, process.env.OUT_DIR ?? '../.shots');
mkdirSync(out, { recursive: true });

const OWNER = { name: 'Grace Owner', pin: '1234', password: 'owner-pass-1' };

const browser = await chromium.launch(
  process.env.DAWA_CHROMIUM_PATH ? { executablePath: process.env.DAWA_CHROMIUM_PATH } : {},
);
const ctx = await browser.newContext({
  viewport: { width: 1280, height: 800 },
  deviceScaleFactor: 2,
  colorScheme: 'light',
});
const page = await ctx.newPage();
await page.addInitScript(() => {
  const cheap = { N: 1024, r: 8, p: 1 };
  window.__DAWA_TEST_HASH_COSTS__ = { pin: cheap, password: cheap };
});
const shot = (name) => page.screenshot({ path: `${out}/${name}.png` });
const goTo = async (id) => {
  const t = page.getByTestId(id);
  if (!(await t.isVisible())) await page.getByTestId('nav-more').click();
  await t.click();
};

await page.goto(base);
await page.getByTestId('eula-agree').check();
await page.getByTestId('eula-name').fill(OWNER.name);
await page.getByTestId('eula-accept').click();
await page.getByTestId('fr-name').fill(OWNER.name);
await page.getByTestId('fr-password').fill(OWNER.password);
await page.getByTestId('fr-password2').fill(OWNER.password);
await page.getByTestId('fr-pin').fill(OWNER.pin);
await page.getByTestId('fr-pin2').fill(OWNER.pin);
await page.getByTestId('fr-submit').click();
await page.getByTestId('session-user').waitFor({ timeout: 30000 });

const isDemo = (await page.getByTestId('demo-banner').count()) > 0;
if (isDemo) {
  // The demo loads its sample data by itself once the owner is in.
  await page.getByTestId('demo-setup').waitFor({ state: 'detached', timeout: 240000 });
  await page.getByTestId('nav-products').click();
} else {
  await page.getByTestId('nav-products').click();
  await page.getByTestId('sample-data-panel').scrollIntoViewIfNeeded();
  await page.getByTestId('load-sample-data').click();
  await page.getByTestId('sample-data-message').waitFor({ timeout: 240000 });
}
await page.waitForTimeout(1500);
await shot('products');

await page.getByTestId('nav-retail-pos').click();
const search = page.getByTestId('pos-search-input');
for (const q of ['para', 'amox', 'cough']) {
  await search.fill(q);
  await page.waitForTimeout(700);
  await search.focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
}
await shot('pos');

await page.getByTestId('nav-alerts').click();
await page.waitForTimeout(1200);
await shot('alerts');

await goTo('nav-reports');
await page.waitForTimeout(2500);
await shot('reports');

await page.getByTestId('nav-receiving').click();
await page.waitForTimeout(1200);
await shot('receiving');

await goTo('nav-wholesale');
await page.waitForTimeout(1200);
await shot('wholesale');

await page.setViewportSize({ width: 390, height: 844 });
await page.getByTestId('nav-retail-pos').click();
await page.waitForTimeout(800);
await shot('pos-phone');

await browser.close();
console.log(`saved to ${out}`);
