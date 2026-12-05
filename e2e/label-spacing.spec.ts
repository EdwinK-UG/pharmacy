import { expect, test, type Page } from '@playwright/test';
import { openApp } from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

/**
 * A field label keeps 6-10px of air above its input (it used to touch it on Sell), at desktop and
 * phone width.
 */
async function gap(page: Page, label: string, input: string): Promise<number> {
  const l = await page.locator(label).first().boundingBox();
  const i = await page.locator(input).first().boundingBox();
  if (!l || !i) throw new Error(`no box for ${label} / ${input}`);
  return Math.round(i.y - (l.y + l.height));
}

test('Sell: the "Scan or search" label has air above the field (desktop)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openApp(page);
  const g = await gap(page, 'label[for="pos-search"]', '[data-testid="pos-search-input"]');
  expect(g).toBeGreaterThanOrEqual(6);
  expect(g).toBeLessThanOrEqual(10);
});

for (const width of [1280, 390]) {
  test(`Receive: form labels have air above their fields at ${String(width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await openApp(page);
    await goTo(page, 'nav-receiving');
    for (const [text, input] of [
      ['Supplier', '[data-testid="grn-supplier-select"]'],
      ['Invoice No', '[data-testid="grn-invoice-no"]'],
    ] as const) {
      const g = await gap(page, `label:text-is("${text}")`, input);
      expect(g, `${text} label gap`).toBeGreaterThanOrEqual(6);
      expect(g, `${text} label gap`).toBeLessThanOrEqual(10);
    }
  });
}
