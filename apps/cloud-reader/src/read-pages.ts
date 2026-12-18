import { toB64, type CloudInvoiceResponse, type CloudMeta } from '@dawa/cloud-reading';
import type { VisionProvider, VisionResult } from './provider.js';
import { mergeInvoicePages, normalizeInvoicePage, type InvoicePage } from './sanity.js';

/**
 * The parts of a read that do not depend on who is asking: running the model on each image, and
 * turning the page answers into the invoice reply. ONE module for the licensed Worker and the free
 * Invoice Reader (free-reader/), so both read invoices the same way whatever the provider.
 */

/** Runs the model on each image (at most `parallel` at a time) and keeps the order. */
export async function readAll(
  provider: VisionProvider,
  images: Uint8Array[],
  model: string,
  prompt: string,
  maxTokens: number,
  timeoutMs: number,
  parallel: number,
  disableThinking: boolean,
  system?: string,
): Promise<VisionResult[]> {
  const out: VisionResult[] = new Array<VisionResult>(images.length);
  for (let i = 0; i < images.length; i += parallel) {
    const slice = images.slice(i, i + parallel);
    const results = await Promise.all(
      slice.map((img) =>
        provider.read({
          model,
          prompt,
          imageBase64: toB64(img),
          maxTokens,
          timeoutMs,
          disableThinking,
          ...(system ? { system } : {}),
        }),
      ),
    );
    results.forEach((r, j) => {
      out[i + j] = r;
    });
  }
  return out;
}

/**
 * The invoice reply from the page answers (null for a page that gave nothing usable), in page
 * order. `badRows` counts compact rows that had to be flagged.
 */
export function invoiceBodyFrom(
  answers: readonly (Record<string, unknown> | null)[],
  badRows: number,
  nowMs: number,
  meta: CloudMeta,
): CloudInvoiceResponse {
  return invoiceBodyFromPages(
    answers.map((a) => (a === null ? null : normalizeInvoicePage(a, nowMs))),
    badRows,
    meta,
  );
}

/** As `invoiceBodyFrom`, from pages already normalized (cloud reading Max checks them first). */
export function invoiceBodyFromPages(
  pageReads: readonly (InvoicePage | null)[],
  badRows: number,
  meta: CloudMeta,
  extraNotes: readonly string[] = [],
): CloudInvoiceResponse {
  const failedPages: number[] = [];
  const pages: InvoicePage[] = [];
  pageReads.forEach((p, i) => {
    if (p === null) failedPages.push(i);
    else pages.push(p);
  });
  const merged = mergeInvoicePages(pages);
  const notes = [...merged.notes, ...extraNotes];
  if (failedPages.length > 0) {
    notes.push(
      `Page ${failedPages.map((p) => String(p + 1)).join(', ')} could not be read. Read it again or read it on this computer.`,
    );
  }
  if (badRows > 0) {
    notes.push(
      `${String(badRows)} row${badRows === 1 ? '' : 's'} could not be read cleanly. Check the lines marked amber.`,
    );
  }
  return {
    kind: 'invoice',
    header: merged.header,
    lines: merged.lines,
    totalMatches: merged.totalMatches,
    failedPages,
    notes,
    meta,
  };
}
