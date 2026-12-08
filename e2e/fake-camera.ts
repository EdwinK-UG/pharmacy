import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { expect, type Page } from '@playwright/test';

async function createBarcode(code: string, scale: number) {
  const require = createRequire(new URL('../apps/web/package.json', import.meta.url));
  type Writer = {
    prepareZXingModule: (options: { overrides: { wasmBinary: Uint8Array } }) => void;
    writeBarcode: (
      text: string,
      options: object,
    ) => Promise<{ svg: string; image: Blob | null; error: string }>;
  };
  const mod = (await import(
    pathToFileURL(require.resolve('zxing-wasm/writer')).href
  )) as Partial<Writer> & {
    default?: Writer;
  };
  const { prepareZXingModule, writeBarcode } = mod.default ?? mod;
  if (!prepareZXingModule || !writeBarcode) throw new Error('zxing-wasm writer not found');
  // Generate the test barcode from the installed package, even when the test runner is offline.
  const wasmBinary = readFileSync(require.resolve('zxing-wasm/writer/zxing_writer.wasm'));
  prepareZXingModule({ overrides: { wasmBinary } });
  // Code 128 carries the demo seed's made-up numbers without requiring an EAN-13 check digit.
  const symbol = await writeBarcode(code, { format: 'Code128', withQuietZones: true, scale });
  expect(symbol.error).toBe('');
  return symbol;
}

/** A synthetic barcode PNG for tests that select a saved image. */
export async function barcodePhoto(code: string): Promise<Buffer> {
  const { image } = await createBarcode(code, 3);
  if (!image) throw new Error('zxing-wasm did not produce a barcode PNG');
  return Buffer.from(await image.arrayBuffer());
}

/** Draws a synthetic barcode on a canvas and serves it as the camera. */
export async function installFakeCamera(page: Page, code: string): Promise<void> {
  const symbol = await createBarcode(code, 1);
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
