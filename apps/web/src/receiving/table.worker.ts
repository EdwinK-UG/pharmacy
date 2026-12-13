/// <reference lib="webworker" />
import { parseCsvText, parseXlsxBuffer } from '@dawa/ingest';

/**
 * Reads a supplier's invoice file (.xlsx, .xls or .csv) away from the screen, as the move-in import
 * does, so a large or odd file never holds up the till.
 */
export interface TableWorkerRequest {
  bytes: Uint8Array;
  isXlsx: boolean;
}

export type TableWorkerResponse = { ok: true; rows: string[][] } | { ok: false; message: string };

self.onmessage = (event: MessageEvent<TableWorkerRequest>) => {
  const { bytes, isXlsx } = event.data;
  let reply: TableWorkerResponse;
  try {
    const rows = isXlsx
      ? parseXlsxBuffer(bytes)
      : parseCsvText(new TextDecoder('utf-8').decode(bytes));
    reply = { ok: true, rows };
  } catch (err) {
    reply = { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  self.postMessage(reply);
};
