import { generateMoveInTemplateXlsx } from '@dawa/ingest/legacy';
import * as legacy from '@dawa/ingest/legacy';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { ParseWorkerRequest, ParseWorkerResponse } from './parse.worker.js';

/**
 * T27 PERF-8 (PR #193 review): the move-in worker parses a spreadsheet once and gives the same
 * sheets to the preview and the bundle. `spreadsheet-dense.test.ts` (ingest) counts the parses of
 * these steps; this holds the worker to the steps. Synthetic data only.
 */
vi.mock('@dawa/ingest/legacy', async (importOriginal) => {
  const real = await importOriginal<typeof import('@dawa/ingest/legacy')>();
  return {
    ...real,
    readMoveInSheets: vi.fn(real.readMoveInSheets),
    inspectMoveInSpreadsheet: vi.fn(real.inspectMoveInSpreadsheet),
    readMoveInSpreadsheet: vi.fn(real.readMoveInSpreadsheet),
  };
});

const posted: ParseWorkerResponse[] = [];
const worker: { onmessage: ((e: { data: ParseWorkerRequest }) => void) | null } & {
  postMessage: (m: ParseWorkerResponse) => void;
} = { onmessage: null, postMessage: (m) => posted.push(m) };
vi.stubGlobal('self', worker);
await import('./parse.worker.js');

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('the move-in worker parses a spreadsheet once (T27 PERF-8)', () => {
  it('hands the sheets it read to the preview and the bundle', async () => {
    const file = new File([generateMoveInTemplateXlsx().slice()], 'stock.xlsx');
    worker.onmessage?.({ data: { id: 1, kind: 'parse-file', file } });
    await vi.waitFor(() => {
      expect(posted.map((m) => m.type)).toContain('bundle');
    });
    const read = vi.mocked(legacy.readMoveInSheets);
    expect(read).toHaveBeenCalledTimes(1);
    const sheets = read.mock.results[0]?.value as unknown;
    expect(vi.mocked(legacy.inspectMoveInSpreadsheet).mock.calls[0]?.[1]).toBe(sheets);
    expect(vi.mocked(legacy.readMoveInSpreadsheet).mock.calls[0]?.[1]?.sheets).toBe(sheets);
  });
});
