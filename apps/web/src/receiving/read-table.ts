import { parseCsvText, parseXlsxBuffer } from '@dawa/ingest';
import type { TableWorkerRequest, TableWorkerResponse } from './table.worker.js';

/** A file that takes longer than this to read is given up on, and the till carries on. */
export const TABLE_READ_TIMEOUT_MS = 30_000;

export const TABLE_READ_TOO_SLOW =
  'That file took too long to read. Check that it opens in Excel, or save it as CSV and try again.';

/** The part of a Worker this needs (a stand-in in tests). */
export interface TableWorkerLike {
  onmessage: ((event: MessageEvent<TableWorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: TableWorkerRequest): void;
  terminate(): void;
}

function defaultWorker(): TableWorkerLike | null {
  if (typeof Worker === 'undefined') return null;
  return new Worker(new URL('./table.worker.ts', import.meta.url), { type: 'module' });
}

function readHere(bytes: Uint8Array, isXlsx: boolean): string[][] {
  return isXlsx ? parseXlsxBuffer(bytes) : parseCsvText(new TextDecoder('utf-8').decode(bytes));
}

/**
 * The rows of a supplier's invoice file, read in a worker. Where there are no workers (tests), it
 * is read here instead.
 */
export function readInvoiceTable(
  bytes: Uint8Array,
  isXlsx: boolean,
  options: { timeoutMs?: number; makeWorker?: () => TableWorkerLike | null } = {},
): Promise<string[][]> {
  const worker = (options.makeWorker ?? defaultWorker)();
  if (!worker) return Promise.resolve().then(() => readHere(bytes, isXlsx));
  return new Promise<string[][]>((resolve, reject) => {
    const finish = (fn: () => void) => {
      clearTimeout(timer);
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
      fn();
    };
    const timer = setTimeout(
      () => finish(() => reject(new Error(TABLE_READ_TOO_SLOW))),
      options.timeoutMs ?? TABLE_READ_TIMEOUT_MS,
    );
    worker.onmessage = (event) => {
      const reply = event.data;
      finish(() => (reply.ok ? resolve(reply.rows) : reject(new Error(reply.message))));
    };
    worker.onerror = (event) => {
      event.preventDefault();
      finish(() => reject(new Error(event.message || 'That file could not be read.')));
    };
    worker.postMessage({ bytes, isXlsx });
  });
}
