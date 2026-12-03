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
  ): Promise<{ pages: PhotoPageResult[]; flags: string }>;
  renderSynthetic(spec: SyntheticInvoiceSpec): Promise<string[]>;
}

const api: HarnessApi = {
  async initOcr() {
    const t0 = performance.now();
    engine = await createPaddleOcrEngine();
    return { initMs: performance.now() - t0 };
  },
  async ocrPages(imageUrls, flagsSpec) {
    if (!engine) throw new Error('initOcr() first');
    const blobs: Blob[] = [];
    for (const url of imageUrls) {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`image fetch failed: ${String(resp.status)}`);
      blobs.push(await resp.blob());
    }
    const flags = parseReaderFlags(flagsSpec);
    const pages = await readPhotoPages(blobs, engine, { flags });
    return { pages, flags: describeReaderFlags(flags) };
  },
  renderSynthetic: renderInvoicePhotos,
};

(window as unknown as { __dawaReader: HarnessApi }).__dawaReader = api;
(window as unknown as { __dawaReaderReady: boolean }).__dawaReaderReady = true;
