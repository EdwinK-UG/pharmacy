import type { OcrBoxItem, PhotoPageResult, ReaderFlags } from '@dawa/ingest';

export type OcrWorkerRequest =
  | { id: number; kind: 'invoicePage'; file: Blob; flags: ReaderFlags; maxDecodeSide?: number }
  | { id: number; kind: 'text'; image: Blob };

export type OcrWorkerResponse =
  | { id: number; ok: true; kind: 'invoicePage'; pages: PhotoPageResult[] }
  | { id: number; ok: true; kind: 'text'; items: OcrBoxItem[] }
  | { id: number; ok: false; message: string };

type Request = OcrWorkerRequest extends infer R
  ? R extends unknown
    ? Omit<R, 'id'>
    : never
  : never;

/** What the page needs of a Worker (a fake one in tests). */
export interface OcrWorkerLike {
  postMessage(message: OcrWorkerRequest): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<OcrWorkerResponse>) => void) | null;
  onerror: ((event: Event) => void) | null;
}

export const OCR_WORKER_FAILED =
  'The photo reader could not start on this computer. Reload the page and try again.';

function startOcrWorker(): OcrWorkerLike {
  return new Worker(new URL('./ocr.worker.js', import.meta.url), {
    type: 'module',
  }) as unknown as OcrWorkerLike;
}

/**
 * One long-lived photo reader in a worker, so the models load once and the screen keeps working
 * while a photo is read. If the worker fails to load, the photos waiting on it fail with a plain
 * message and the next photo starts a new worker.
 */
export function createOcrClient(start: () => OcrWorkerLike = startOcrWorker) {
  let worker: OcrWorkerLike | null = null;
  let nextId = 1;
  const waiting = new Map<
    number,
    { resolve: (res: OcrWorkerResponse & { ok: true }) => void; reject: (err: Error) => void }
  >();

  const failAll = (message: string) => {
    worker?.terminate();
    worker = null;
    const pending = [...waiting.values()];
    waiting.clear();
    for (const w of pending) w.reject(new Error(message));
  };

  const ensure = (): OcrWorkerLike => {
    if (worker) return worker;
    const w = start();
    w.onmessage = (event) => {
      const res = event.data;
      const entry = waiting.get(res.id);
      if (!entry) return;
      waiting.delete(res.id);
      if (res.ok) entry.resolve(res);
      else entry.reject(new Error(res.message));
    };
    w.onerror = (event) => {
      event.preventDefault();
      failAll(OCR_WORKER_FAILED);
    };
    worker = w;
    return w;
  };

  const send = (req: Request): Promise<OcrWorkerResponse & { ok: true }> =>
    new Promise((resolve, reject) => {
      let w: OcrWorkerLike;
      try {
        w = ensure();
      } catch {
        reject(new Error(OCR_WORKER_FAILED));
        return;
      }
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      try {
        w.postMessage({ ...req, id } as OcrWorkerRequest);
      } catch (err) {
        waiting.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

  return {
    /** Only dispose privately owned clients, never the shared singleton. */
    dispose: () => failAll('Read cancelled'),
    /** OCRs one invoice photo (orientation, cleaning and reading); the table is built on the page. */
    async readInvoicePage(
      file: Blob,
      flags: ReaderFlags,
      maxDecodeSide?: number,
    ): Promise<PhotoPageResult[]> {
      const res = await send({
        kind: 'invoicePage',
        file,
        flags,
        ...(maxDecodeSide ? { maxDecodeSide } : {}),
      });
      return res.kind === 'invoicePage' ? res.pages : [];
    },
    /** The text boxes found on one picture (the pack reader's passes). */
    async readText(image: Blob): Promise<OcrBoxItem[]> {
      const res = await send({ kind: 'text', image });
      return res.kind === 'text' ? res.items : [];
    },
  };
}

let shared: ReturnType<typeof createOcrClient> | null = null;

/** The app's one photo reader. */
export function ocrClient(): ReturnType<typeof createOcrClient> {
  shared ??= createOcrClient();
  return shared;
}
