import { generateSyntheticProducts, PharmacySearchIndex, type SearchHit } from '@dawa/search';

type SearchWorkerRequest =
  | { id: number; kind: 'init'; count: number }
  | { id: number; kind: 'search'; query: string; limit?: number };

type SearchWorkerResponse =
  | {
      id: number;
      ok: true;
      data:
        | { size: number; vocabularySize: number; generateMs: number; buildMs: number }
        | { hits: SearchHit[]; workerMs: number };
    }
  | { id: number; ok: false; error: string };

let index: PharmacySearchIndex | null = null;

self.addEventListener('message', (event: MessageEvent<SearchWorkerRequest>) => {
  const req = event.data;
  try {
    if (req.kind === 'init') {
      const t0 = performance.now();
      const products = generateSyntheticProducts(req.count);
      const t1 = performance.now();
      index = new PharmacySearchIndex(products);
      const t2 = performance.now();
      const resp: SearchWorkerResponse = {
        id: req.id,
        ok: true,
        data: {
          size: index.size,
          vocabularySize: index.vocabularySize,
          generateMs: t1 - t0,
          buildMs: t2 - t1,
        },
      };
      self.postMessage(resp);
      return;
    }

    if (!index) throw new Error('Search index not initialized');
    const t0 = performance.now();
    const hits = index.search(req.query, req.limit ?? 20);
    const workerMs = performance.now() - t0;
    const resp: SearchWorkerResponse = {
      id: req.id,
      ok: true,
      data: { hits, workerMs },
    };
    self.postMessage(resp);
  } catch (err: unknown) {
    const resp: SearchWorkerResponse = {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(resp);
  }
});
