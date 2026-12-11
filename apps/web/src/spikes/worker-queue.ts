import type { WorkerRequest, WorkerResponse } from '@dawa/db';

/**
 * The worker's message loop: one request at a time, in arrival order. A replay yields between
 * pages, and nothing may run on the connection in between (the caller's transaction is open around
 * it), so a request starts only once the one before it has answered (R1-P2 (d)).
 *
 * The chain never stays rejected: if posting an answer ever threw, every later request would
 * otherwise wait forever (review #164).
 */
export function serialRequests(
  handle: (req: WorkerRequest) => Promise<unknown>,
  post: (resp: WorkerResponse) => void,
): (req: WorkerRequest) => Promise<void> {
  let queue: Promise<void> = Promise.resolve();
  return (req) => {
    queue = queue
      .then(() =>
        handle(req).then(
          (data) => post({ id: req.id, ok: true, data }),
          (err: unknown) =>
            post({
              id: req.id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
        ),
      )
      .catch(() => undefined);
    return queue;
  };
}
