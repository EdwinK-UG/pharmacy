import { PharmacySearchIndex, type IndexedProduct, type SearchHit } from '@dawa/search';

/**
 * The Sell search index with an optional on-disk snapshot of its documents (PERF1).
 *
 * Why: on every start the catalogue is read from the database (the main thread, about 0.6 s on a
 * slow PC) and THEN the index is built from it (the search worker, about 0.4 s): one after the other.
 * With a snapshot the worker restores the documents from the browser's own storage and builds the
 * index WHILE the main thread is still reading the database. When the database read finishes, the
 * new documents are compared with the restored ones by a content fingerprint. Equal: the restored
 * index is kept and only the in-stock flags are applied (stock changes with every sale, so the
 * snapshot never holds it). Different, missing, unreadable or corrupt: the index is built from the
 * documents just read, exactly as before, and the snapshot is rewritten. The database stays the
 * only truth; a snapshot can only ever save time, never change an answer.
 */
export interface SnapshotStore {
  load(): Promise<{ fp: string; products: IndexedProduct[] } | null>;
  save(fp: string, products: IndexedProduct[]): Promise<void>;
}

/** Bump when the shape of an indexed document or the index's use of it changes: old snapshots are ignored. */
export const SNAPSHOT_VERSION = 1;

/**
 * A fingerprint of everything the index is built from (never the stock flag): two 32-bit FNV-1a
 * hashes over the documents in order, plus the count. A different list gives a different value;
 * a collision would need both hashes to collide.
 */
export function fingerprint(products: readonly IndexedProduct[]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ SNAPSHOT_VERSION;
  const feed = (s: string) => {
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + 31), 0x85ebca6b);
    }
    h1 = Math.imul(h1 ^ 0xff, 0x01000193);
    h2 = Math.imul(h2 ^ 0xfe, 0x85ebca6b);
  };
  for (const p of products) {
    feed(p.id);
    feed(p.brandName);
    feed(p.genericName);
    feed(p.strength);
    feed(p.dosageForm);
    feed(String(p.salesFreq));
    for (const s of p.synonyms) feed(s);
    feed('|');
    for (const b of p.barcodes) feed(b);
    feed(';');
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return `${String(SNAPSHOT_VERSION)}:${String(products.length)}:${hex(h1)}${hex(h2)}`;
}

export class PosSearchState {
  private products: IndexedProduct[] = [];
  private index = new PharmacySearchIndex([]);
  private restoredFp: string | null = null;
  private restoring: Promise<void> = Promise.resolve();
  /** A build has happened: from then on the live index is never replaced by a saved one. */
  private built = false;
  /** What the last `build` did, for tests and the start-up timing. */
  lastBuild: 'restored' | 'rebuilt' | 'none' = 'none';

  constructor(private readonly store: SnapshotStore | null) {}

  /** Starts restoring the snapshot. Never throws; a bad snapshot is just not used. */
  restore(): Promise<void> {
    // Only before the first build: later reloads must never swap an older copy (every product out of
    // stock, old names) over the index that was built from the database.
    if (!this.store || this.restoredFp !== null || this.built) return this.restoring;
    const store = this.store;
    this.restoring = (async () => {
      try {
        const snap = await store.load();
        if (!snap || snap.products.length === 0) return;
        // A snapshot whose own fingerprint does not match its documents is damaged: ignore it.
        if (fingerprint(snap.products) !== snap.fp) return;
        this.products = snap.products;
        this.index = new PharmacySearchIndex(this.products);
        this.restoredFp = snap.fp;
      } catch {
        this.restoredFp = null;
      }
    })();
    return this.restoring;
  }

  /** Makes the index equal to `fresh` (the documents just read from the database). */
  async build(fresh: IndexedProduct[]): Promise<number> {
    await this.restoring;
    this.built = true;
    const fp = fingerprint(fresh);
    if (this.restoredFp === fp && this.products.length === fresh.length) {
      const stock = new Map(fresh.map((p) => [p.id, p.inStock]));
      for (const p of this.products) p.inStock = stock.get(p.id) ?? false;
      this.lastBuild = 'restored';
      return this.index.size;
    }
    this.products = fresh;
    this.index = new PharmacySearchIndex(this.products);
    this.restoredFp = null;
    this.lastBuild = 'rebuilt';
    if (this.store) {
      // Off the critical path; a failed save only means the next start rebuilds.
      void this.store.save(fp, fresh.map(plainDoc)).catch(() => undefined);
    }
    return this.index.size;
  }

  /**
   * In-stock flags, and after a sale the sales frequency (review R3-S5): the index reads both from
   * the live documents at search time, so no rebuild is needed.
   */
  updateStock(
    updates: ReadonlyArray<{ id: string; inStock: boolean; salesFreq?: number }>,
  ): number {
    const map = new Map(updates.map((u) => [u.id, u]));
    for (const p of this.products) {
      const next = map.get(p.id);
      if (next === undefined) continue;
      p.inStock = next.inStock;
      if (next.salesFreq !== undefined) p.salesFreq = next.salesFreq;
    }
    return this.index.size;
  }

  search(query: string, limit: number): SearchHit[] {
    return this.index.search(query, limit);
  }

  get size(): number {
    return this.index.size;
  }
}

/** A copy that is safe to hand to storage while the live documents keep changing their stock flag. */
function plainDoc(p: IndexedProduct): IndexedProduct {
  return { ...p, synonyms: [...p.synonyms], barcodes: [...p.barcodes], inStock: false };
}

// ---- the browser's storage (IndexedDB), used by the worker -----------------------------------

const DB_NAME = 'dawa-pos-search';
const STORE = 'snapshot';
const KEY = 'index';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB unavailable'));
  });
}

/** The snapshot kept in IndexedDB (in the worker, so reading and writing never touch the page). */
export function indexedDbSnapshotStore(): SnapshotStore | null {
  if (typeof indexedDB === 'undefined') return null;
  return {
    async load() {
      const db = await openDb();
      try {
        return await new Promise((resolve, reject) => {
          const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(KEY);
          req.onsuccess = () =>
            resolve((req.result as { fp: string; products: IndexedProduct[] } | undefined) ?? null);
          req.onerror = () => reject(req.error ?? new Error('read failed'));
        });
      } finally {
        db.close();
      }
    },
    async save(fp, products) {
      const db = await openDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).put({ fp, products }, KEY);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('write failed'));
          tx.onabort = () => reject(tx.error ?? new Error('write aborted'));
        });
      } finally {
        db.close();
      }
    },
  };
}
