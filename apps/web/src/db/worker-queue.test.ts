/**
 * T17 / R1-P2 (d), review #164: the SQLite worker answers one request at a time, in arrival order.
 * A replay yields between pages, so without this an `execute` sent meanwhile would run inside the
 * replay's transaction, half way through it.
 */
import type { WorkerRequest, WorkerResponse } from '@dawa/db';
import { describe, expect, it } from 'vitest';
import { serialRequests } from './worker-queue.js';

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('the worker message loop', () => {
  it('an execute sent during a replay waits until the replay has answered', async () => {
    const log: string[] = [];
    const posted: WorkerResponse[] = [];
    const handle = async (req: WorkerRequest): Promise<unknown> => {
      log.push(`start ${req.kind}`);
      if (req.kind === 'replay') {
        // A replay yields to the event loop between pages.
        for (let page = 0; page < 3; page += 1) {
          await tick();
          log.push(`replay page ${String(page)}`);
        }
      }
      log.push(`end ${req.kind}`);
      return req.kind === 'replay' ? 3 : null;
    };
    const send = serialRequests(handle, (resp) => posted.push(resp));
    void send({ id: 1, kind: 'begin' });
    void send({ id: 2, kind: 'replay', fromCheckpoint: false });
    await send({ id: 3, kind: 'execute', sql: 'SELECT 1', parameters: [] });
    expect(log).toEqual([
      'start begin',
      'end begin',
      'start replay',
      'replay page 0',
      'replay page 1',
      'replay page 2',
      'end replay',
      'start execute',
      'end execute',
    ]);
    expect(posted.map((p) => p.id)).toEqual([1, 2, 3]);
    expect(posted[1]).toEqual({ id: 2, ok: true, data: 3 });
  });

  it('a failed request answers with its error, and the next one still runs', async () => {
    const posted: WorkerResponse[] = [];
    const send = serialRequests(
      (req) =>
        req.kind === 'commit' ? Promise.reject(new Error('no transaction')) : Promise.resolve(7),
      (resp) => posted.push(resp),
    );
    void send({ id: 1, kind: 'commit' });
    await send({ id: 2, kind: 'pragmas' });
    expect(posted).toEqual([
      { id: 1, ok: false, error: 'no transaction' },
      { id: 2, ok: true, data: 7 },
    ]);
  });

  it('if posting an answer throws, later requests are still answered', async () => {
    const posted: WorkerResponse[] = [];
    let failNext = true;
    const send = serialRequests(
      (req) => (req.kind === 'close' ? Promise.reject(new Error('closed')) : Promise.resolve(null)),
      (resp) => {
        if (failNext) {
          failNext = false;
          throw new Error('could not clone the answer');
        }
        posted.push(resp);
      },
    );
    void send({ id: 1, kind: 'close' });
    await send({ id: 2, kind: 'pragmas' });
    expect(posted).toEqual([{ id: 2, ok: true, data: null }]);
  });
});
