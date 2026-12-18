import type { ReadingMode } from '@dawa/core';
import { draftFromCloudInvoice, type PhotoPageResult } from '@dawa/ingest';
import {
  cloudReaderBaseUrl,
  effectiveReadingMode,
  extractInvoiceFromImageFile,
  getDeviceReadingOverride,
  markReadingNoticeSeen,
  newReadSessionId,
  readInvoiceInCloud,
  readWithPolicy,
  readingNoticeSeen,
  setDeviceReadingOverride,
  type CloudIdentity,
  type ReadPrompts,
} from '@dawa/reader-kit';
import type {
  ProductListWorkerRequest,
  ProductListWorkerResponse,
} from '../matching/product-list.worker.js';
import { parseUntrustedProductTable, type ParsedTablePreview } from '../matching/product-list.js';
import type { ClientProduct, LearnedAlias, ReaderInvoice } from '../model/types.js';
import { readerInvoiceFromDraft } from '../review/checks.js';
import { readInvoiceInFreeCloud, type FreeCloudReadOptions } from './free-cloud.js';

export interface ReadInvoicePhotosParams {
  files: readonly File[];
  identity: CloudIdentity | null;
  readingMode: ReadingMode;
  products: readonly ClientProduct[];
  aliases: readonly LearnedAlias[];
  prompts: ReadPrompts;
  onProgress?: (message: string) => void;
  /**
   * false: read only on this device, whatever the licence or setting (the free reader inside
   * DawaTill before activation). The cloud reader is never called.
   */
  cloudAllowed?: boolean;
}

export type ReadInvoiceResult =
  | { status: 'ok'; invoice: ReaderInvoice; notice: string | null }
  | { status: 'cancelled' };

function appCloudReaderBaseUrl(): string {
  const configuredUrl = ((import.meta as { env?: Record<string, string | undefined> }).env ?? {})[
    'VITE_CLOUD_READER_URL'
  ];
  const testMode = typeof __DAWA_TEST_MODE__ !== 'undefined' ? __DAWA_TEST_MODE__ : false;
  return cloudReaderBaseUrl({ configuredUrl, testMode });
}

/**
 * Reads 1..N invoice photos using cloud reading first (when licensed & online)
 * with automatic offline fallback via PaddleOCR in the OCR worker.
 */
export async function readInvoicePhotosForApp(
  params: ReadInvoicePhotosParams,
): Promise<ReadInvoiceResult> {
  const { files, readingMode, products, aliases, prompts, onProgress } = params;
  const cloudAllowed = params.cloudAllowed ?? true;
  const identity = cloudAllowed ? params.identity : null;
  if (files.length === 0) {
    throw new Error('Add at least one invoice photo first.');
  }

  const effectiveMode = identity
    ? effectiveReadingMode(readingMode, getDeviceReadingOverride())
    : 'offline';
  const sessionId = newReadSessionId();

  const outcome = await readWithPolicy({
    mode: effectiveMode,
    online: typeof navigator === 'undefined' ? true : navigator.onLine,
    noticeSeen: readingNoticeSeen(),
    markNoticeSeen: () => markReadingNoticeSeen(),
    chooseOfflineForDevice: () => setDeviceReadingOverride('offline'),
    prompts,
    cloud: async () => {
      if (!cloudAllowed || !identity) {
        throw new Error('No active licence for cloud reading');
      }
      onProgress?.('Reading invoice photos in the cloud...');
      const cloudResp = await readInvoiceInCloud(files, sessionId, identity, {
        baseUrl: appCloudReaderBaseUrl(),
      });
      const draftResult = draftFromCloudInvoice(cloudResp);
      const invoiceTotal =
        cloudResp.header.total !== null ? Math.round(cloudResp.header.total) : null;
      return readerInvoiceFromDraft(
        draftResult,
        draftResult.confidences,
        'cloud',
        products,
        aliases,
        invoiceTotal,
        cloudResp.notes,
      );
    },
    offline: async () => {
      onProgress?.('Reading invoice photos on this computer...');
      let previousPages: PhotoPageResult[] = [];
      let lastDraft = null;
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        if (!file) continue;
        onProgress?.(`Reading page ${i + 1} of ${files.length} on this computer...`);
        const extracted = await extractInvoiceFromImageFile(file, { previousPages });
        previousPages = extracted.pages;
        lastDraft = extracted.draft;
      }
      if (!lastDraft) throw new Error('No photo selected');
      return readerInvoiceFromDraft(
        lastDraft,
        lastDraft.confidences,
        'offline',
        products,
        aliases,
        null,
        [],
      );
    },
  });

  if (outcome.source === 'cancelled') {
    return { status: 'cancelled' };
  }

  if (outcome.source === 'cloud') {
    return { status: 'ok', invoice: outcome.value, notice: null };
  }

  const notice = outcome.fellBack?.message ?? null;
  return { status: 'ok', invoice: outcome.value, notice };
}

/**
 * Reads the photos with the site's free cloud reader (Gemini or DeepSeek, as picked), only after the person pressed
 * "Read in the cloud". The answer goes through the same checks as every other read: an unknown pack
 * size still blocks the export. Throws FreeCloudError with plain words when it cannot read.
 */
export async function readInvoicePhotosInFreeCloud(
  params: Pick<ReadInvoicePhotosParams, 'files' | 'products' | 'aliases' | 'onProgress'>,
  opts: FreeCloudReadOptions = {},
): Promise<ReadInvoiceResult> {
  const { files, products, aliases, onProgress } = params;
  if (files.length === 0) throw new Error('Add at least one invoice photo first.');
  onProgress?.('Reading invoice photos in the cloud...');
  const resp = await readInvoiceInFreeCloud(files, opts);
  const draft = draftFromCloudInvoice(resp);
  const total = resp.header.total !== null ? Math.round(resp.header.total) : null;
  return {
    status: 'ok',
    invoice: readerInvoiceFromDraft(
      draft,
      draft.confidences,
      'cloud',
      products,
      aliases,
      total,
      resp.notes,
    ),
    notice: null,
  };
}

let workerSeq = 1;

/**
 * Parses an untrusted CSV/XLSX product list file inside a dedicated Web Worker
 * (falling back to direct parse in non-Worker test environments).
 */
export async function parseProductListFileInWorker(file: File): Promise<ParsedTablePreview> {
  const buffer = await file.arrayBuffer();
  if (typeof Worker === 'undefined') {
    return parseUntrustedProductTable(file.name, new Uint8Array(buffer));
  }
  return await new Promise<ParsedTablePreview>((resolve, reject) => {
    const worker = new Worker(new URL('../matching/product-list.worker.ts', import.meta.url), {
      type: 'module',
    });
    const id = workerSeq++;
    const cleanup = () => worker.terminate();
    worker.addEventListener('message', (event: MessageEvent<ProductListWorkerResponse>) => {
      const msg = event.data;
      if (msg.id !== id) return;
      cleanup();
      if (msg.ok) resolve(msg.preview);
      else reject(new Error(msg.error));
    });
    worker.addEventListener('error', (err) => {
      cleanup();
      reject(new Error(err.message || 'Could not read that file.'));
    });
    const req: ProductListWorkerRequest = { id, filename: file.name, buffer };
    worker.postMessage(req, [buffer]);
  });
}
