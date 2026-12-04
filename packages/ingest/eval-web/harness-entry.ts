import {
  createPaddleOcrEngine,
  describeReaderFlags,
  parseReaderFlags,
  readPhotoPages,
  type OcrEngine,
  type PhotoPageResult,
} from '../src/index.js';
import { renderInvoicePhotos } from './render.js';
import type { SyntheticInvoiceSpec } from '../src/synthetic/spec.js';

/**
 * Runs INSIDE headless Chromium (`pnpm reader:eval`): the same photo reader module the app uses
 * (`src/photo-reader.ts`), the same PP-OCRv6 tiny models and the same wasm runtime, served from
 * localhost. The Node side hands over image URLs and flags and receives the draft and timings.
 */

let engine: OcrEngine | null = null;

export interface HarnessApi {
  initOcr(): Promise<{ initMs: number }>;
  /** Preprocess (per the flags) and OCR the photos; table reconstruction is done by the caller. */
  ocrPages(
    imageUrls: string[],
    flagsSpec: string,
    ocrMaxSide?: number,
  ): Promise<{ pages: PhotoPageResult[]; flags: string }>;
  renderSynthetic(spec: SyntheticInvoiceSpec): Promise<string[]>;
  /**
   * Timing aid: re-scale one photo so its longest side is each of `sides` (up or down), and time
   * decode, encode and OCR at each size. Used to see where the seconds per page go.
   */
  timeSizes(
    imageUrl: string,
    sides: number[],
  ): Promise<Array<{ side: number; encodeMs: number; ocrMs: number; tokens: number }>>;
}

const api: HarnessApi = {
  async initOcr() {
    const t0 = performance.now();
    engine = await createPaddleOcrEngine();
    return { initMs: performance.now() - t0 };
  },
  async ocrPages(imageUrls, flagsSpec, ocrMaxSide) {
    if (!engine) throw new Error('initOcr() first');
    const blobs: Blob[] = [];
    for (const url of imageUrls) {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`image fetch failed: ${String(resp.status)}`);
      blobs.push(await resp.blob());
    }
    const flags = parseReaderFlags(flagsSpec);
    const pages = await readPhotoPages(blobs, engine, {
      flags,
      ...(ocrMaxSide ? { maxDecodeSide: ocrMaxSide } : {}),
    });
    return { pages, flags: describeReaderFlags(flags) };
  },
  renderSynthetic: renderInvoicePhotos,
  async timeSizes(imageUrl, sides) {
    if (!engine) throw new Error('initOcr() first');
    const blob = await (await fetch(imageUrl)).blob();
    const bmp = await createImageBitmap(blob);
    const out: Array<{ side: number; encodeMs: number; ocrMs: number; tokens: number }> = [];
    for (const side of sides) {
      const k = side / Math.max(bmp.width, bmp.height);
      const w = Math.round(bmp.width * k);
      const h = Math.round(bmp.height * k);
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d')?.drawImage(bmp, 0, 0, w, h);
      const t0 = performance.now();
      const scaled: Blob = await new Promise((res, rej) =>
        c.toBlob((b) => (b ? res(b) : rej(new Error('encode'))), 'image/jpeg', 0.95),
      );
      const t1 = performance.now();
      const r = await engine.predict(scaled);
      const t2 = performance.now();
      out.push({
        side,
        encodeMs: Math.round(t1 - t0),
        ocrMs: Math.round(t2 - t1),
        tokens: r[0]?.items.length ?? 0,
      });
    }
    return out;
  },
};

(window as unknown as { __dawaReader: HarnessApi }).__dawaReader = api;
(window as unknown as { __dawaReaderReady: boolean }).__dawaReaderReady = true;
