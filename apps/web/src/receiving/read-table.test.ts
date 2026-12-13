import { describe, expect, it } from 'vitest';
import { readInvoiceTable, TABLE_READ_TOO_SLOW, type TableWorkerLike } from './read-table.js';
import type { TableWorkerRequest, TableWorkerResponse } from './table.worker.js';

const csv = (text: string) => new TextEncoder().encode(text);

/** A stand-in worker: `answer` decides what it sends back (or nothing). */
function fakeWorker(answer: (req: TableWorkerRequest) => TableWorkerResponse | null) {
  const state = { terminated: false, sent: null as TableWorkerRequest | null };
  const w: TableWorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(req) {
      state.sent = req;
      const reply = answer(req);
      if (reply) {
        queueMicrotask(() => w.onmessage?.({ data: reply } as MessageEvent<TableWorkerResponse>));
      }
    },
    terminate() {
      state.terminated = true;
    },
  };
  return { w, state };
}

describe('reading a supplier invoice file', () => {
  it('reads here when there are no workers', async () => {
    const rows = await readInvoiceTable(csv('Item,Qty\nPanadol,2\n'), false, {
      makeWorker: () => null,
    });
    expect(rows).toEqual([
      ['Item', 'Qty'],
      ['Panadol', '2'],
    ]);
  });

  it('takes the rows the worker sends and closes it', async () => {
    const { w, state } = fakeWorker(() => ({ ok: true, rows: [['A'], ['1']] }));
    await expect(readInvoiceTable(csv('A\n1\n'), false, { makeWorker: () => w })).resolves.toEqual([
      ['A'],
      ['1'],
    ]);
    expect(state.sent?.isXlsx).toBe(false);
    expect(state.terminated).toBe(true);
  });

  it('passes on what the worker could not read', async () => {
    const { w } = fakeWorker(() => ({ ok: false, message: 'Not a spreadsheet' }));
    await expect(readInvoiceTable(csv('x'), true, { makeWorker: () => w })).rejects.toThrow(
      'Not a spreadsheet',
    );
  });

  it('gives up on a file that takes too long and stops the worker', async () => {
    const { w, state } = fakeWorker(() => null);
    await expect(
      readInvoiceTable(csv('x'), true, { makeWorker: () => w, timeoutMs: 20 }),
    ).rejects.toThrow(TABLE_READ_TOO_SLOW);
    expect(state.terminated).toBe(true);
  });
});
