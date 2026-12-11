import type { IndexedProduct } from '@dawa/search';
import { describe, expect, it } from 'vitest';
import { fingerprint, PosSearchState, type SnapshotStore } from './pos-search-state.js';

const doc = (id: string, brand: string, over: Partial<IndexedProduct> = {}): IndexedProduct => ({
  id,
  brandName: brand,
  genericName: 'paracetamol',
  synonyms: ['pcm'],
  strength: '500mg',
  dosageForm: 'tablet',
  barcodes: [`bc-${id}`],
  salesFreq: 1,
  inStock: true,
  ...over,
});

class MemStore implements SnapshotStore {
  saved: { fp: string; products: IndexedProduct[] } | null = null;
  saves = 0;
  loadError = false;
  async load() {
    if (this.loadError) throw new Error('storage unavailable');
    return this.saved ? structuredClone(this.saved) : null;
  }
  async save(fp: string, products: IndexedProduct[]) {
    this.saves += 1;
    this.saved = structuredClone({ fp, products });
  }
}

const catalogue = () => [doc('a', 'Panadol'), doc('b', 'Cetamol'), doc('c', 'Hedon')];

describe('fingerprint', () => {
  it('ignores the stock flag, sees every other change', () => {
    const base = fingerprint(catalogue());
    expect(fingerprint(catalogue().map((p) => ({ ...p, inStock: false })))).toBe(base);
    expect(fingerprint([doc('a', 'Panadol'), doc('b', 'Cetamol'), doc('c', 'Hedon X')])).not.toBe(
      base,
    );
    expect(fingerprint(catalogue().slice(0, 2))).not.toBe(base);
    const moved = catalogue();
    moved[1] = doc('b', 'Cetamol', { barcodes: ['other'] });
    expect(fingerprint(moved)).not.toBe(base);
  });
});

describe('PosSearchState with a saved index', () => {
  it('no snapshot: builds from the documents and saves one', async () => {
    const store = new MemStore();
    const st = new PosSearchState(store);
    await st.restore();
    await st.build(catalogue());
    expect(st.lastBuild).toBe('rebuilt');
    await Promise.resolve();
    expect(store.saves).toBe(1);
    expect(st.search('cetamol', 5)[0]?.productId).toBe('b');
    // the saved copy never carries a stock flag
    expect(store.saved?.products.every((p) => p.inStock === false)).toBe(true);
  });

  it('identical documents: the restored index is kept, only the stock flags are applied', async () => {
    const store = new MemStore();
    const first = new PosSearchState(store);
    await first.build(catalogue());
    const second = new PosSearchState(store);
    void second.restore();
    const fresh = catalogue().map((p) => ({ ...p, inStock: p.id === 'a' }));
    await second.build(fresh);
    expect(second.lastBuild).toBe('restored');
    expect(store.saves).toBe(1); // nothing rewritten
    const hits = second.search('pcm', 5);
    expect(hits.find((h) => h.productId === 'a')?.inStock).toBe(true);
    expect(hits.find((h) => h.productId === 'b')?.inStock).toBe(false);
    // a sale later: updateStock still works on the restored index
    second.updateStock([{ id: 'b', inStock: true }]);
    expect(second.search('pcm', 5).find((h) => h.productId === 'b')?.inStock).toBe(true);
  });

  it('a changed catalogue (renamed, added, removed product): rebuilt from the new documents, snapshot rewritten', async () => {
    const store = new MemStore();
    await new PosSearchState(store).build(catalogue());
    const st = new PosSearchState(store);
    void st.restore();
    const changed = [doc('a', 'Panadol Extra'), doc('b', 'Cetamol'), doc('d', 'Augmentin')];
    await st.build(changed);
    expect(st.lastBuild).toBe('rebuilt');
    expect(st.search('augmentin', 5)[0]?.productId).toBe('d');
    expect(st.search('hedon', 5)).toHaveLength(0); // the removed product is gone
    await Promise.resolve();
    expect(store.saves).toBe(2);
    expect(store.saved?.fp).toBe(fingerprint(changed));
  });

  it('a damaged snapshot (documents do not match their fingerprint) is ignored', async () => {
    const store = new MemStore();
    store.saved = { fp: fingerprint(catalogue()), products: [doc('a', 'Tampered')] };
    const st = new PosSearchState(store);
    void st.restore();
    await st.build(catalogue());
    expect(st.lastBuild).toBe('rebuilt');
    expect(st.search('tampered', 5)).toHaveLength(0);
  });

  it('storage that fails to read, or no storage at all: builds as before', async () => {
    const bad = new MemStore();
    bad.loadError = true;
    const a = new PosSearchState(bad);
    void a.restore();
    await a.build(catalogue());
    expect(a.lastBuild).toBe('rebuilt');
    expect(a.search('hedon', 5)[0]?.productId).toBe('c');
    const b = new PosSearchState(null);
    await b.restore();
    await b.build(catalogue());
    expect(b.search('hedon', 5)[0]?.productId).toBe('c');
  });

  it('a build that arrives before the restore finishes waits for it', async () => {
    const store = new MemStore();
    await new PosSearchState(store).build(catalogue());
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const slow: SnapshotStore = {
      load: async () => {
        await gate;
        return store.load();
      },
      save: (fp, p) => store.save(fp, p),
    };
    const st = new PosSearchState(slow);
    void st.restore();
    const built = st.build(catalogue());
    release();
    await built;
    expect(st.lastBuild).toBe('restored');
  });
});

describe('a saved index never replaces a live one', () => {
  it('restore() after a build changes nothing: same hits, same stock flags', async () => {
    const store = new MemStore();
    // an old copy with every product out of stock, from an earlier catalogue
    store.saved = {
      fp: fingerprint(catalogue()),
      products: catalogue().map((p) => ({ ...p, inStock: false })),
    };
    const st = new PosSearchState(store);
    const live = [
      doc('a', 'Panadol'),
      doc('b', 'Panadol Extra', { inStock: false }),
      doc('n', 'Brand New'),
    ];
    await st.build(live);
    const before = st.search('panadol', 5).map((h) => [h.productId, h.inStock]);
    expect(before[0]).toEqual(['a', true]);
    await st.restore();
    expect(st.search('panadol', 5).map((h) => [h.productId, h.inStock])).toEqual(before);
    expect(st.search('brand new', 5)[0]?.productId).toBe('n');
  });
});

describe('sales frequency after a sale (review R3-S5)', () => {
  it('an update that carries a frequency re-ranks equal matches without a rebuild', async () => {
    const st = new PosSearchState(null);
    await st.build([
      doc('x', 'Cetrizal', { salesFreq: 4 }),
      doc('y', 'Cetrizal', { salesFreq: 1 }),
    ]);
    expect(st.search('cetrizal', 5)[0]?.productId).toBe('x');
    st.updateStock([{ id: 'y', inStock: true, salesFreq: 16 }]);
    expect(st.search('cetrizal', 5)[0]?.productId).toBe('y');
    // a stock-only update leaves the frequency as it was
    st.updateStock([{ id: 'y', inStock: true }]);
    expect(st.search('cetrizal', 5)[0]?.productId).toBe('y');
  });
});
