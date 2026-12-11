/**
 * T17 / R1-P2 (d), review #164: the main thread's side of the in-worker replay. Progress messages
 * reach the caller's `onProgress` and do not settle the request; the final answer does.
 */
import { describe, expect, it } from 'vitest';
import {
  SqliteWasmWorkerExecutor,
  type WorkerRequest,
  type WorkerResponse,
} from './wasm-executor.js';

/** Enough of a Worker: records what is posted, and lets the test answer. */
function fakeWorker() {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const posted: WorkerRequest[] = [];
  const worker = {
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    removeEventListener: () => undefined,
    postMessage: (msg: WorkerRequest) => posted.push(msg),
    terminate: () => undefined,
  };
  const answer = (msg: WorkerResponse) => {
    for (const fn of listeners.get('message') ?? []) fn({ data: msg });
  };
  return { worker: worker as unknown as Worker, posted, answer };
}

describe('SqliteWasmWorkerExecutor.replayProjections', () => {
  it('routes progress to onProgress and resolves only with the final answer', async () => {
    const { worker, posted, answer } = fakeWorker();
    const executor = new SqliteWasmWorkerExecutor(worker);
    const seen: Array<[number, number]> = [];
    let settled = false;
    const replay = executor
      .replayProjections({ fromCheckpoint: true, onProgress: (d, t) => seen.push([d, t]) })
      .then((n) => {
        settled = true;
        return n;
      });
    expect(posted).toEqual([{ kind: 'replay', fromCheckpoint: true, id: 1 }]);
    answer({ id: 1, progress: { done: 0, total: 4 } });
    answer({ id: 99, progress: { done: 1, total: 1 } }); // another request's: ignored
    answer({ id: 1, progress: { done: 4, total: 4 } });
    await Promise.resolve();
    expect(settled).toBe(false);
    answer({ id: 1, ok: true, data: 4 });
    expect(await replay).toBe(4);
    expect(seen).toEqual([
      [0, 4],
      [4, 4],
    ]);
  });

  it('a failed replay rejects with the worker’s message', async () => {
    const { worker, answer } = fakeWorker();
    const executor = new SqliteWasmWorkerExecutor(worker);
    const replay = executor.replayProjections({ fromCheckpoint: false });
    answer({ id: 1, progress: { done: 0, total: 2 } });
    answer({ id: 1, ok: false, error: 'disk I/O error' });
    await expect(replay).rejects.toThrow('disk I/O error');
  });
});
