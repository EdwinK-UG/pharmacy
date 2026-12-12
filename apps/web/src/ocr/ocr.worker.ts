import { createPaddleOcrEngine, readPhotoPages, type OcrEngine } from '@dawa/ingest';
import type { OcrWorkerRequest, OcrWorkerResponse } from './ocr-client.js';

/**
 * The on-device photo reader (PaddleOCR, models and runtime from our own origin, ADR-004), away
 * from the page: reading an invoice page takes seconds (review R5: about 6.6 s on average), and
 * while it ran on the page the whole app froze. One engine serves invoice photos and pack photos.
 */

/**
 * PaddleOCR turns a photo into OpenCV's image with a page canvas (`document.createElement('canvas')`
 * and `cv.imread`, which also tests `instanceof HTMLImageElement / HTMLCanvasElement`). A worker has
 * no page, so it gets an offscreen canvas for that one step, and names for the two page-only types
 * that nothing here is an instance of. The pixels read are the same.
 */
function lendCanvasToPaddle(): void {
  const g = globalThis as Record<string, unknown>;
  if (g['document'] !== undefined || typeof OffscreenCanvas !== 'function') return;
  g['document'] = {
    createElement(tag: string) {
      if (tag !== 'canvas') throw new Error(`No <${tag}> in the photo reader`);
      return new OffscreenCanvas(1, 1);
    },
  };
  g['HTMLImageElement'] ??= function HTMLImageElement() {};
  g['HTMLCanvasElement'] ??= function HTMLCanvasElement() {};
}

lendCanvasToPaddle();

let engine: Promise<OcrEngine> | null = null;

function ocrEngine(): Promise<OcrEngine> {
  engine ??= createPaddleOcrEngine().catch((err: unknown) => {
    engine = null;
    throw err;
  });
  return engine;
}

async function handle(req: OcrWorkerRequest): Promise<OcrWorkerResponse> {
  const ocr = await ocrEngine();
  if (req.kind === 'invoicePage') {
    // Decoded, turned the right way up, cleaned and read here: only the text goes back.
    const pages = await readPhotoPages([req.file], ocr, {
      flags: req.flags,
      ...(req.maxDecodeSide ? { maxDecodeSide: req.maxDecodeSide } : {}),
    });
    return { id: req.id, ok: true, kind: 'invoicePage', pages };
  }
  const res = await ocr.predict(req.image);
  return { id: req.id, ok: true, kind: 'text', items: res[0]?.items ?? [] };
}

self.onmessage = (event: MessageEvent<OcrWorkerRequest>) => {
  const req = event.data;
  handle(req).then(
    (res) => self.postMessage(res),
    (err: unknown) =>
      self.postMessage({
        id: req.id,
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      } satisfies OcrWorkerResponse),
  );
};
