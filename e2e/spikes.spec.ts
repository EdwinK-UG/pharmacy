import { expect, test } from '@playwright/test';

async function waitForSpikeHarness(page: import('@playwright/test').Page) {
  await page.goto('/?spike=1');
  await page.getByTestId('spike-harness-ready').waitFor({ state: 'attached', timeout: 15_000 });
}

test.describe('M02 Phase 0 Spikes (unthrottled & 4x CPU throttled)', () => {
  test('Spike (a): SQLite-WASM OPFS SAH-pool + Kysely persistence & latency', async ({
    page,
    context,
  }) => {
    const cdp = await context.newCDPSession(page);
    await waitForSpikeHarness(page);

    // Unthrottled
    const unthrottled = await page.evaluate(() => {
      if (!window.__DAWA_SPIKES__) throw new Error('Spike harness not mounted');
      return window.__DAWA_SPIKES__.runSqliteSpike('/dawa-spike-1x.sqlite3');
    });
    expect(unthrottled.vfs).toBe('opfs-sahpool');
    expect(unthrottled.synchronous).toBe(2); // FULL
    expect(unthrottled.foreignKeys).toBe(1);
    expect(unthrottled.committedCount).toBe(100);
    expect(unthrottled.rollbackVerified).toBe(true);

    // Reload and verify OPFS persistence across restarts
    await page.reload();
    await page.getByTestId('spike-harness-ready').waitFor({ state: 'attached', timeout: 15_000 });
    const persisted = await page.evaluate(() => {
      if (!window.__DAWA_SPIKES__) throw new Error('Spike harness not mounted');
      return window.__DAWA_SPIKES__.verifySqlitePersistence('/dawa-spike-1x.sqlite3');
    });
    expect(persisted.vfs).toBe('opfs-sahpool');
    expect(persisted.persistedCount).toBe(100);

    // 4x Chromium CDP CPU throttling (proxy for 4 GB Windows 10 PC)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const throttled4x = await page.evaluate(() => {
      if (!window.__DAWA_SPIKES__) throw new Error('Spike harness not mounted');
      return window.__DAWA_SPIKES__.runSqliteSpike('/dawa-spike-4x.sqlite3');
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });

    expect(throttled4x.vfs).toBe('opfs-sahpool');
    expect(throttled4x.committedCount).toBe(100);
    expect(throttled4x.rollbackVerified).toBe(true);

    console.log('[SPIKE_A_METRICS]', JSON.stringify({ unthrottled, persisted, throttled4x }));
  });

  test('Spike (b): 20,000-product search in Web Worker meets <50ms p95 budget', async ({
    page,
    context,
  }) => {
    const cdp = await context.newCDPSession(page);
    await waitForSpikeHarness(page);

    // Unthrottled
    const unthrottled = await page.evaluate(() => {
      if (!window.__DAWA_SPIKES__) throw new Error('Spike harness not mounted');
      return window.__DAWA_SPIKES__.runSearchSpike(20_000);
    });
    expect(unthrottled.size).toBe(20_000);
    expect(unthrottled.allMatched).toBe(true);
    expect(unthrottled.anchorPcmId).toBe('prod-anchor-pcm-500');
    expect(unthrottled.p95Ms).toBeLessThan(50);

    // 4x Chromium CDP CPU throttling
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const throttled4x = await page.evaluate(() => {
      if (!window.__DAWA_SPIKES__) throw new Error('Spike harness not mounted');
      return window.__DAWA_SPIKES__.runSearchSpike(20_000);
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });

    expect(throttled4x.size).toBe(20_000);
    expect(throttled4x.allMatched).toBe(true);
    expect(throttled4x.anchorPcmId).toBe('prod-anchor-pcm-500');
    expect(throttled4x.p95Ms).toBeLessThan(50);

    console.log('[SPIKE_B_METRICS]', JSON.stringify({ unthrottled, throttled4x }));
  });

  test('Spike (c): Offline PaddleOCR (PP-OCRv6_tiny ONNX) on synthetic Ugandan invoice', async ({
    page,
    context,
  }) => {
    // Allow extra timeout for initial 6 MB model download + 4x throttled ONNX WASM inference
    test.setTimeout(180_000);

    const cdp = await context.newCDPSession(page);
    await waitForSpikeHarness(page);

    // Initialize models (fetches ~6 MB PP-OCRv6_tiny det+rec once)
    const initResult = await page.evaluate(() => {
      if (!window.__DAWA_SPIKES__) throw new Error('Spike harness not mounted');
      return window.__DAWA_SPIKES__.initOcr();
    });
    expect(initResult.detModel).toBe('PP-OCRv6_tiny_det');
    expect(initResult.recModel).toBe('PP-OCRv6_tiny_rec');

    // Switch completely offline BEFORE running OCR inference
    await context.setOffline(true);

    const unthrottled = await page.evaluate(() => {
      if (!window.__DAWA_SPIKES__) throw new Error('Spike harness not mounted');
      return window.__DAWA_SPIKES__.runOcrOffline();
    });
    expect(unthrottled.itemCount).toBeGreaterThan(5);
    expect(unthrottled.recall).toBeGreaterThanOrEqual(0.75);

    // 4x Chromium CDP CPU throttling (still completely offline)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const throttled4x = await page.evaluate(() => {
      if (!window.__DAWA_SPIKES__) throw new Error('Spike harness not mounted');
      return window.__DAWA_SPIKES__.runOcrOffline();
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });

    expect(throttled4x.itemCount).toBeGreaterThan(5);
    expect(throttled4x.recall).toBeGreaterThanOrEqual(0.75);

    console.log('[SPIKE_C_METRICS]', JSON.stringify({ initResult, unthrottled, throttled4x }));
  });
});
