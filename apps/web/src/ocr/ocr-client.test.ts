import { DEFAULT_READER_FLAGS, type PhotoPageResult } from '@dawa/ingest';
import { describe, expect, it } from 'vitest';
import {
  createOcrClient,
  OCR_WORKER_FAILED,
  type OcrWorkerLike,
  type OcrWorkerRequest,
  type OcrWorkerResponse,
} from './ocr-client.js';

const page: PhotoPageResult = {
  tokens: [{ text: 'Amoxil', x: 1, y: 2 }],
  width: 100,
  height: 200,
  preprocess: { rotationDeg: 0, orientationProbes: 0, blueInk: null, deskew: null },
  timings: { preprocessMs: 1, ocrMs: 2, orientationMs: 0 },
};

/** A worker that answers each request in turn with `answer`, or fails to load. */
function fakeWorker(answer: (req: OcrWorkerRequest) => OcrWorkerResponse | 'load-error') {
  const started: Array<{ sent: OcrWorkerRequest[]; terminated: boolean }> = [];
  const start = (): OcrWorkerLike => {
    const record = { sent: [] as OcrWorkerRequest[], terminated: false };
    started.push(record);
    const w: OcrWorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage(req) {
        record.sent.push(req);
        const res = answer(req);
        queueMicrotask(() => {
          if (res === 'load-error') w.onerror?.({ preventDefault() {} } as Event);
          else w.onmessage?.({ data: res } as MessageEvent<OcrWorkerResponse>);
        });
      },
      terminate() {
        record.terminated = true;
      },
    };
    return w;
  };
  return { start, started };
}

describe('the photo reader in a worker', () => {
  it('reads invoice pages and pack text in one worker, started once', async () => {
    const fake = fakeWorker((req) =>
      req.kind === 'invoicePage'
        ? { id: req.id, ok: true, kind: 'invoicePage', pages: [page] }
        : { id: req.id, ok: true, kind: 'text', items: [{ text: 'EXP 03/27' }] },
    );
    const client = createOcrClient(fake.start);
    const photo = new Blob(['x']);
    await expect(client.readInvoicePage(photo, DEFAULT_READER_FLAGS, 3000)).resolves.toEqual([
      page,
    ]);
    await expect(client.readText(photo)).resolves.toEqual([{ text: 'EXP 03/27' }]);
    expect(fake.started).toHaveLength(1);
    expect(fake.started[0]?.sent.map((r) => r.kind)).toEqual(['invoicePage', 'text']);
    expect(fake.started[0]?.sent[0]).toMatchObject({ maxDecodeSide: 3000, file: photo });
  });

  it("passes on the reader's own error", async () => {
    const fake = fakeWorker((req) => ({ id: req.id, ok: false, message: 'Model file not found' }));
    const client = createOcrClient(fake.start);
    await expect(client.readText(new Blob(['x']))).rejects.toThrow('Model file not found');
  });

  it('a worker that fails to load gives a plain message, and the next photo starts a new one', async () => {
    let calls = 0;
    const fake = fakeWorker((req) =>
      ++calls === 1 ? 'load-error' : { id: req.id, ok: true, kind: 'text', items: [] },
    );
    const client = createOcrClient(fake.start);
    await expect(client.readText(new Blob(['x']))).rejects.toThrow(OCR_WORKER_FAILED);
    expect(fake.started[0]?.terminated).toBe(true);
    await expect(client.readText(new Blob(['x']))).resolves.toEqual([]);
    expect(fake.started).toHaveLength(2);
  });

  it('a browser that cannot start a worker gives the same plain message', async () => {
    const client = createOcrClient(() => {
      throw new Error('Worker is not defined');
    });
    await expect(client.readInvoicePage(new Blob(['x']), DEFAULT_READER_FLAGS)).rejects.toThrow(
      OCR_WORKER_FAILED,
    );
  });
});
