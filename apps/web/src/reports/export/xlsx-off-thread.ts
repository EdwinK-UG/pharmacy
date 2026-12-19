import type { ExportMetadata } from '@dawa/core';
import type { ExportIdentity, ReportDocument } from '../model.js';

export interface XlsxWorkerRequest {
  doc: ReportDocument;
  identity: ExportIdentity;
  meta: ExportMetadata;
  stamp: string;
}

export type XlsxWorkerResponse = { ok: true; bytes: Uint8Array } | { ok: false; message: string };

/** Starts the worker; `null` where there are no workers (unit tests, very old browsers). */
export type StartWorker = () => Worker | null;

function startXlsxWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  return new Worker(new URL('./xlsx.worker.ts', import.meta.url), { type: 'module' });
}

async function buildHere(req: XlsxWorkerRequest): Promise<Uint8Array> {
  const { buildXlsx } = await import('./xlsx.js');
  return buildXlsx(req.doc, req.identity, req.meta, req.stamp);
}

/**
 * Builds the Excel file in a worker, so the screen keeps responding (review R4-P2). If the worker
 * cannot start or cannot load (for example its file is missing from an old offline cache), the
 * file is built here as before, so an export never fails for that reason. An error from the
 * workbook itself is reported, not retried.
 */
export function buildXlsxOffThread(
  req: XlsxWorkerRequest,
  start: StartWorker = startXlsxWorker,
): Promise<Uint8Array> {
  let worker: Worker | null;
  try {
    worker = start();
  } catch {
    worker = null;
  }
  if (!worker) return buildHere(req);
  const w = worker;
  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false;
    const finish = () => {
      settled = true;
      w.terminate();
    };
    w.onmessage = (event: MessageEvent<XlsxWorkerResponse>) => {
      if (settled) return;
      finish();
      if (event.data.ok) resolve(event.data.bytes);
      else reject(new Error(event.data.message));
    };
    w.onerror = (event: Event) => {
      if (settled) return;
      finish();
      event.preventDefault();
      buildHere(req).then(resolve, reject);
    };
    w.postMessage(req);
  });
}
