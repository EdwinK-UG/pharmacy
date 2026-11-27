import { PharmacySearchIndex, type IndexedProduct, type SearchHit } from '@dawa/search';

export type PosSearchWorkerPayload =
  | { kind: 'build'; products: IndexedProduct[] }
  | { kind: 'search'; query: string; limit: number };

export type PosSearchWorkerRequest = PosSearchWorkerPayload & { id: number };

export type PosSearchWorkerResponse =
  | { id: number; ok: true; data: { size: number } | SearchHit[] }
  | { id: number; ok: false; error: string };

let index = new PharmacySearchIndex([]);

self.addEventListener('message', (event: MessageEvent<PosSearchWorkerRequest>) => {
  const req = event.data;
  try {
    if (req.kind === 'build') {
      index = new PharmacySearchIndex(req.products);
      self.postMessage({
        id: req.id,
        ok: true,
        data: { size: index.size },
      } satisfies PosSearchWorkerResponse);
      return;
    }

    const hits = index.search(req.query, req.limit);
    self.postMessage({
      id: req.id,
      ok: true,
      data: hits,
    } satisfies PosSearchWorkerResponse);
  } catch (err) {
    self.postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    } satisfies PosSearchWorkerResponse);
  }
});
