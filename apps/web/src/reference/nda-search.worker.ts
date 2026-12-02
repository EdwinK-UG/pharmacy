import {
  decodeNdaDictionary,
  type NdaDictionaryFile,
  type NdaEntry,
} from '@dawa/core/nda-dictionary';
import { PharmacySearchIndex } from '@dawa/search';

/**
 * Search over the offline NDA drug dictionary. It lives in its own worker so the register is
 * decoded and indexed off the main thread, and only when a person starts creating a product: the
 * sign-in screen and the till never wait for it.
 */

export type NdaWorkerRequest =
  | { id: number; kind: 'init' }
  | { id: number; kind: 'search'; query: string; limit: number }
  | { id: number; kind: 'entries' };

export type NdaWorkerResponse =
  | { id: number; ok: true; data: { version: string; size: number } | NdaEntry[] }
  | { id: number; ok: false; error: string };

let entries: NdaEntry[] = [];
let index: PharmacySearchIndex | null = null;
let version = '';

async function init(): Promise<void> {
  if (index) return;
  // The register is a separate chunk: it is fetched here, from our own origin (precached for
  // offline use), the first time and never at start-up.
  const mod = (await import('./nda-dictionary.json')) as unknown as {
    default: NdaDictionaryFile;
  };
  const file = mod.default;
  entries = decodeNdaDictionary(file);
  version = file.version;
  index = new PharmacySearchIndex(
    entries.map((e, i) => ({
      id: String(i),
      brandName: e.brand,
      genericName: e.generic,
      synonyms: [e.nda],
      strength: e.strengthText,
      dosageForm: e.form ?? '',
      barcodes: [],
      salesFreq: 0,
      // The search gives "in stock" a small lead on a tie: here that is "in the current register", so
      // a registration the NDA still lists is offered before an older one with the same name.
      inStock: e.inCurrentRegister,
    })),
  );
}

self.addEventListener('message', (event: MessageEvent<NdaWorkerRequest>) => {
  const req = event.data;
  void (async () => {
    try {
      await init();
      if (req.kind === 'init') {
        self.postMessage({
          id: req.id,
          ok: true,
          data: { version, size: entries.length },
        } satisfies NdaWorkerResponse);
        return;
      }
      if (req.kind === 'entries') {
        // The whole register, for the invoice reader's suggestions (rankCandidates).
        self.postMessage({ id: req.id, ok: true, data: entries } satisfies NdaWorkerResponse);
        return;
      }
      const hits = index?.search(req.query, req.limit) ?? [];
      const found = hits
        .map((h) => entries[Number(h.productId)])
        .filter((e): e is NdaEntry => e !== undefined);
      self.postMessage({ id: req.id, ok: true, data: found } satisfies NdaWorkerResponse);
    } catch (err) {
      self.postMessage({
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      } satisfies NdaWorkerResponse);
    }
  })();
});
