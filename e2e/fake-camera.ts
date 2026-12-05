import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { expect, type Page } from '@playwright/test';

/**
 * Draws `code` as a Code 128 barcode on a canvas and serves it as the camera. (The demo seed's
 * made-up EAN-13 numbers do not pass the EAN check digit, so a real EAN symbol would be rejected by
 * the decoder; Code 128 carries the same digits.) The symbol comes from the same zxing-wasm package
 * the app decodes with.
 */
export async function installFakeCamera(page: Page, code: string): Promise<void> {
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
