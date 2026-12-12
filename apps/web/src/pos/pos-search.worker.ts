import type { IndexedProduct, SearchHit } from '@dawa/search';
import { indexedDbSnapshotStore, PosSearchState } from './pos-search-state.js';

export type PosSearchWorkerPayload =
  | { kind: 'restore' }
  | { kind: 'build'; products: IndexedProduct[] }
  | { kind: 'updateStock'; updates: Array<{ id: string; inStock: boolean; salesFreq?: number }> }
  | { kind: 'search'; query: string; limit: number };

export type PosSearchWorkerRequest = PosSearchWorkerPayload & { id: number };

export type PosSearchWorkerResponse =
  | { id: number; ok: true; data: { size: number } | SearchHit[] }
  | { id: number; ok: false; error: string };

const state = new PosSearchState(indexedDbSnapshotStore());

self.addEventListener('message', (event: MessageEvent<PosSearchWorkerRequest>) => {
  const req = event.data;
  const reply = (data: { size: number } | SearchHit[]) =>
    self.postMessage({ id: req.id, ok: true, data } satisfies PosSearchWorkerResponse);
  const fail = (err: unknown) =>
    self.postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    } satisfies PosSearchWorkerResponse);
  try {
    if (req.kind === 'restore') {
      void state.restore().then(() => reply({ size: state.size }), fail);
      return;
    }
    if (req.kind === 'build') {
      // Waits for a restore in progress; reuses it when the documents are identical.
      state.build(req.products).then((size) => reply({ size }), fail);
      return;
    }
    if (req.kind === 'updateStock') {
      reply({ size: state.updateStock(req.updates) });
      return;
    }
    reply(state.search(req.query, req.limit));
  } catch (err) {
    fail(err);
  }
});
