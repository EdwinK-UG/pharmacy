import { expect, test } from '@playwright/test';
import { openApp } from './auth-helpers.js';

/**
 * Menu panels ("More", the row "..." menus) float over the page. `.ds-glass` sets `position: relative`
 * and used to win over Tailwind's `absolute`, so a panel took room in the layout instead.
 */
test('a menu panel floats over the page and stays on screen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openApp(page);
  const rail = page.locator('aside.ds-side');
  const before = await rail.boundingBox();
  await page.getByTestId('nav-more').click();
  const panel = page.locator('.ds-popover').first();
  await expect(panel).toBeVisible();
  expect(await panel.evaluate((n) => getComputedStyle(n).position)).toBe('absolute');
  const after = await rail.boundingBox();
  expect(after?.height).toBe(before?.height);
  const box = await panel.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(1280);
    expect(box.y + box.height).toBeLessThanOrEqual(800);
  }
});
