import {
  createPaddleOcrEngine,
  readPhotoPages,
  rereadFromTokens,
  type OcrEngine,
  type PhotoColumnLayout,
  type PhotoPageResult,
  type ReaderFlags,
  type ReconstructResult,
} from '@dawa/ingest';

import { resolveOcrMaxSide, resolveReaderFlags } from './reader-flags.js';

let cachedOcr: Promise<OcrEngine> | null = null;

/** The one PaddleOCR engine of this page (PP-OCRv6 tiny models from our own origin, ADR-004). */
function ocrEngine(): Promise<OcrEngine> {
  cachedOcr ??= createPaddleOcrEngine().catch((err: unknown) => {
    cachedOcr = null;
    throw err;
  });
  return cachedOcr;
}

export interface PhotoExtraction {
  draft: ReconstructResult;
  /** Per photo: the OCR tokens, so the columns can be changed without running OCR again. */
  pages: PhotoPageResult[];
  flags: ReaderFlags;
}

export interface PhotoExtractionOptions {
  flags?: ReaderFlags;
  /** The supplier's saved photo layout (used with the `layoutMemory` flag). */
  template?: PhotoColumnLayout | null;
  /** Columns the clerk set by hand: used for every page, this one included. */
  columnOverride?: PhotoColumnLayout | null;
  /** Pages of the same invoice read before this one. */
  previousPages?: readonly PhotoPageResult[];
}

/**
 * T1 On-Device PaddleOCR Photo Assistant (PLAN §5.2, ADR-004): the shared reader of
 * `@dawa/ingest` (the same module `pnpm reader:eval` measures) with the models loaded lazily from
 * our own local origin (/ocr-models/, /ort/) and zero third-party network calls.
 */
export async function extractInvoiceFromImageFile(
  file: Blob,
  options: PhotoExtractionOptions = {},
): Promise<PhotoExtraction> {
  const flags = options.flags ?? resolveReaderFlags();
  const engine = await ocrEngine();
  const maxSide = resolveOcrMaxSide();
  const newPages = await readPhotoPages([file], engine, {
    flags,
    ...(maxSide ? { maxDecodeSide: maxSide } : {}),
  });
  const pages = [...(options.previousPages ?? []), ...newPages];
  return {
    draft: rereadFromTokens(pages, {
      flags,
      template: options.template ?? null,
      columnOverride: options.columnOverride ?? null,
    }),
    pages,
    flags,
  };
}

/** Re-reads the table from the OCR tokens already held (the clerk changed the columns). No OCR. */
export function rereadPhotoPages(
  pages: readonly PhotoPageResult[],
  options: {
    flags: ReaderFlags;
    template?: PhotoColumnLayout | null;
    columnOverride?: PhotoColumnLayout | null;
  },
): ReconstructResult {
  return rereadFromTokens(pages, options);
}
