import { readLayout } from './multi-layout.js';
import {
  rereadFromTokens,
  type PhotoColumnLayout,
  type PhotoPageResult,
  type ReaderFlags,
  type ReconstructResult,
} from '@dawa/ingest';
import { ocrClient } from '../ocr/ocr-client.js';
import { resolveOcrMaxSide, resolveReaderFlags } from './reader-flags.js';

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
 * our own local origin (/ocr-models/, /ort/) and zero third-party network calls, run in a worker.
 */
export async function extractInvoiceFromImageFile(
  file: Blob,
  options: PhotoExtractionOptions = {},
): Promise<PhotoExtraction> {
  const flags = options.flags ?? resolveReaderFlags();
  // Read in a worker, so the app keeps working while the page is read (review R5).
  const newPages = await ocrClient().readInvoicePage(file, flags, resolveOcrMaxSide());
  // Keep tokens for invoice headers, totals, manual column overrides and unsupported layouts.
  if (newPages.length === 1 && newPages[0] && !options.columnOverride && !options.template) {
    const rows = await readLayout(file);
    if (rows.length) newPages[0].layoutRows = rows;
  }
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
