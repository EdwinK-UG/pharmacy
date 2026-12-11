/// <reference lib="webworker" />
import { buildXlsx } from './xlsx.js';
import type { XlsxWorkerRequest, XlsxWorkerResponse } from './xlsx-off-thread.js';

/**
 * Builds a report's Excel file away from the screen (review R4-P2). A 2-year sales-by-product
 * workbook took about 1.1 s to write, and the screen could not respond for all of that time.
 */
self.onmessage = (event: MessageEvent<XlsxWorkerRequest>) => {
  const { doc, identity, meta, stamp } = event.data;
  void buildXlsx(doc, identity, meta, stamp).then(
    (bytes) => {
      const reply: XlsxWorkerResponse = { ok: true, bytes };
      self.postMessage(reply, [bytes.buffer]);
    },
    (e: unknown) => {
      const reply: XlsxWorkerResponse = {
        ok: false,
        message: e instanceof Error ? e.message : String(e),
      };
      self.postMessage(reply);
    },
  );
};
