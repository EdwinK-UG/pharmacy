import { CommandBus, quickAddProduct } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { PharmacySearchIndex, type IndexedProduct } from '@dawa/search';
import { afterEach, describe, expect, it } from 'vitest';
import { PosCatalogueStore, salesFreqOf, type SearchPort } from './catalogue.js';

/** Final review B, item 3: the POS catalogue is an app-level service, refreshed incrementally. */

const TODAY = '2026-11-28';
const dbs: Array<ReturnType<typeof createDawaDb<LedgerDatabase>>> = [];
afterEach(async () => {
  while (dbs.length) await dbs.pop()?.destroy();
});

async function ledger() {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  dbs.push(db);
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, 'dev-web-test', 'unenforced');
  let n = 0;
  const ctx = () => ({
    tenantId: 'ten-local',
    branchId: 'br-main',
    deviceId: 'dev-web-test',
    actorUserId: 'usr-clerk',
    asOfDateIso: TODAY,
    nowMs: Date.UTC(2026, 10, 28, 9, 0) + (n += 10),
  });
  const addProduct = async (id: string, brand: string, barcode: string) => {
    await quickAddProduct(
      bus,
      {
        productId: id,
        brandName: brand,
        regClass: 'OTC',
        units: [
          { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 400, splittable: true },
        ],
      },
      ctx(),
    );
    await bus.dispatch(
      {
        type: 'product_barcode.upserted',
        payload: {
          barcodeId: `bc-${id}`,
          productId: id,
          code: barcode,
          symbology: 'EAN13',
          unitLevel: 'tablet',
        },
      },
      ctx(),
    );
  };
  const receive = (batchId: string, productId: string, qtyBase: number, expiry = '2028-12-31') =>
    bus.dispatch(
      {
        type: 'batch.received',
        payload: {
          batchId,
          productId,
          batchNo: batchId.toUpperCase(),
          expiryDate: expiry,
          costPerBaseUnit: 200,
          receivedAt: '2026-11-28T06:00:00.000Z',
          qtyBase,
          movementId: `mov-${batchId}`,
        },
      },
      ctx(),
    );
  const sell = (productId: string, batchId: string, qtyBase: number) =>
    bus.dispatch(
      {
        type: 'stock.moved',
        payload: {
          movementId: `mov-adj-${batchId}-${String(n)}`,
          batchId,
          productId,
          qtyBase: -qtyBase,
          movementType: 'adjust',
          reason: 'test sale',
        },
      },
      ctx(),
    );
  return { db, bus, ctx, addProduct, receive, sell };
}

/** An in-memory stand-in for the search worker that records what it was asked. */
class MemorySearch implements SearchPort {
  builds = 0;
  stockUpdates: Array<Array<{ id: string; inStock: boolean; salesFreq?: number }>> = [];
  disposed = false;
  private products: IndexedProduct[] = [];
  private index = new PharmacySearchIndex([]);
  build(products: IndexedProduct[]) {
    this.builds += 1;
    this.products = products;
    this.index = new PharmacySearchIndex(products);
    return Promise.resolve();
  }
  updateStock(updates: Array<{ id: string; inStock: boolean; salesFreq?: number }>) {
    this.stockUpdates.push(updates);
    for (const u of updates) {
      const p = this.products.find((x) => x.id === u.id);
      if (p) p.inStock = u.inStock;
      if (p && u.salesFreq !== undefined) p.salesFreq = u.salesFreq;
    }
    return Promise.resolve();
  }
  search(query: string, limit: number) {
    return Promise.resolve(this.index.search(query, limit));
  }
  dispose() {
    this.disposed = true;
  }
}

async function setup() {
  const l = await ledger();
  await l.addProduct('p-pcm', 'Panadol', '6161100123456');
  await l.addProduct('p-amx', 'Amoxil', '6161100777777');
  await l.receive('b-pcm', 'p-pcm', 100);
  await l.receive('b-amx', 'p-amx', 50);
  const search = new MemorySearch();
  let dbReads = 0;
  const store = new PosCatalogueStore({
    getDb: () => {
      dbReads += 1;
      return Promise.resolve(l.db);
    },
    createSearch: () => search,
    today: () => TODAY,
  });
  return { l, search, store, reads: () => dbReads };
}

describe('the POS catalogue as an app-level service', () => {
  it('loads once, shared by everyone who asks, and builds the search index once', async () => {
    const { store, search, reads } = await setup();
    const [a, b] = await Promise.all([store.ensureLoaded(), store.ensureLoaded()]);
    expect(a).toBe(b);
    expect(a.productsById.size).toBe(2);
    expect(a.barcodeToProductId.get('6161100123456')).toBe('p-pcm');
    expect(a.productsById.get('p-pcm')?.totalSellableBase).toBe(100);
    expect(search.builds).toBe(1);
    expect(reads()).toBe(1);
    expect((await store.search('pana', 5))[0]?.productId).toBe('p-pcm');
  });

  it('opening the screen again (a desk switch) rebuilds nothing; only an edit reloads it', async () => {
    const { store, search } = await setup();
    await store.ensureLoaded(0); // started behind the PIN screen
    await store.ensureCurrent(0); // the POS mounts
    await store.ensureCurrent(0); // ... and again after a desk switch
    expect(search.builds).toBe(1);
    await store.ensureCurrent(1); // a product was added: the catalogue version moved on
    expect(search.builds).toBe(2);
    await store.ensureCurrent(1);
    expect(search.builds).toBe(2);
    expect(search.disposed).toBe(false); // the worker lives on
  });

  it('a sale updates the stock on screen at once, then the database confirms it for those products only', async () => {
    const { l, store, search } = await setup();
    await store.ensureLoaded();
    const before = store.snapshot();
    store.applySold([{ productId: 'p-pcm', batchId: 'b-pcm', qtyBase: 30 }]);
    // immediate, synchronous, and a NEW map so the screen re-renders
    const now = store.snapshot();
    expect(now.productsById).not.toBe(before.productsById);
    expect(now.productsById.get('p-pcm')?.totalSellableBase).toBe(70);
    expect(now.productsById.get('p-pcm')?.batches[0]?.qtyBase).toBe(70);
    expect(before.productsById.get('p-pcm')?.totalSellableBase).toBe(100); // old snapshot untouched
    expect(now.productsById.get('p-amx')).toBe(before.productsById.get('p-amx')); // others untouched

    // the ledger really moves, then the background refresh agrees with it
    await l.sell('p-pcm', 'b-pcm', 30);
    const refreshed = await store.refreshProducts(['p-pcm']);
    expect(refreshed.productsById.get('p-pcm')?.totalSellableBase).toBe(70);
    expect(refreshed.productsById.get('p-amx')).toBe(before.productsById.get('p-amx'));
    expect(search.builds).toBe(1); // never a rebuild after a sale
  });

  it('selling the last pack takes the product out of stock in the search index', async () => {
    const { l, store, search } = await setup();
    await store.ensureLoaded();
    store.applySold([{ productId: 'p-amx', batchId: 'b-amx', qtyBase: 50 }]);
    expect(store.snapshot().productsById.get('p-amx')?.totalSellableBase).toBe(0);
    await l.sell('p-amx', 'b-amx', 50);
    await store.refreshProducts(['p-amx']);
    const last = search.stockUpdates.at(-1);
    // the refresh after a sale also carries the product's sales frequency (R3-S5)
    expect(last).toEqual([{ id: 'p-amx', inStock: false, salesFreq: 0 }]);
  });

  it('the incremental refresh gives exactly what a full reload gives', async () => {
    const { l, store } = await setup();
    await store.ensureLoaded();
    await l.sell('p-pcm', 'b-pcm', 12);
    await l.receive('b-pcm-2', 'p-pcm', 40, '2027-05-31');
    await store.refreshProducts(['p-pcm']);
    const incremental = JSON.parse(JSON.stringify([...store.snapshot().productsById.entries()]));
    await store.reloadAll();
    const full = JSON.parse(JSON.stringify([...store.snapshot().productsById.entries()]));
    expect(incremental).toEqual(full);
  });

  it('an expired batch is not sellable stock after a refresh', async () => {
    const { l, store } = await setup();
    await l.receive('b-old', 'p-pcm', 25, '2026-01-31'); // already expired on 2026-11-28
    await store.ensureLoaded();
    const prod = store.snapshot().productsById.get('p-pcm');
    expect(prod?.batches).toHaveLength(2);
    expect(prod?.totalSellableBase).toBe(100); // the 25 expired ones do not count
  });

  it('a failed first load is forgotten, so the next call tries again', async () => {
    const l = await ledger();
    let fail = true;
    const store = new PosCatalogueStore({
      getDb: () => (fail ? Promise.reject(new Error('ledger busy')) : Promise.resolve(l.db)),
      createSearch: () => new MemorySearch(),
      today: () => TODAY,
    });
    await expect(store.ensureLoaded()).rejects.toThrow('ledger busy');
    fail = false;
    await expect(store.ensureLoaded()).resolves.toBeDefined();
  });

  it('notifies subscribers on every change', async () => {
    const { store } = await setup();
    let calls = 0;
    store.subscribe(() => (calls += 1));
    await store.ensureLoaded();
    expect(calls).toBe(1);
    store.applySold([{ productId: 'p-pcm', batchId: 'b-pcm', qtyBase: 1 }]);
    expect(calls).toBe(2);
    store.applySold([{ productId: 'p-pcm', batchId: null, qtyBase: 1 }]); // a no-stock line: nothing to take
    expect(calls).toBe(2);
  });
});

describe('stock that moves outside the POS (wholesale desk, returns)', () => {
  it('a stale catalogue is read again the next time the screen opens, with the same catalogue version', async () => {
    const { l, store, search } = await setup();
    await store.ensureLoaded(0);
    await store.ensureCurrent(0);
    expect(search.builds).toBe(1);

    // the wholesale desk takes 90 of the 100 tablets: nothing tells the POS store yet
    await l.sell('p-pcm', 'b-pcm', 90);
    expect(store.snapshot().productsById.get('p-pcm')?.totalSellableBase).toBe(100);

    store.markStale();
    expect(store.isStale).toBe(true);
    await store.ensureCurrent(0); // same version: only the stale mark brings the reload
    expect(store.snapshot().productsById.get('p-pcm')?.totalSellableBase).toBe(10);
    expect(store.isStale).toBe(false);
    expect(search.builds).toBe(2);

    // and not again until something marks it stale
    await store.ensureCurrent(0);
    expect(search.builds).toBe(2);
  });

  it('a mark made before a queued reload starts is covered by that reload', async () => {
    const { store } = await setup();
    await store.ensureLoaded(0);
    const running = store.reloadAll(0);
    store.markStale(); // the queued read has not started yet, so it will see the new stock
    await running;
    expect(store.isStale).toBe(false);
  });
});

describe("other devices' changes (review R3-M4)", () => {
  it('a remote sale re-reads only the products it names, by product or by batch, with no full load', async () => {
    const { l, search, store } = await setup();
    await store.ensureLoaded();
    expect(store.fullLoads).toBe(1);
    await l.sell('p-pcm', 'b-pcm', 30);
    await l.sell('p-amx', 'b-amx', 50);
    await store.refreshStock({ productIds: ['p-pcm'], batchIds: ['b-amx'] });
    expect(store.fullLoads).toBe(1);
    expect(search.builds).toBe(1);
    expect(store.snapshot().productsById.get('p-pcm')?.totalSellableBase).toBe(70);
    expect(store.snapshot().productsById.get('p-amx')?.totalSellableBase).toBe(0);
    // Still current: a scan goes ahead at once, from the refreshed snapshot.
    expect(store.isCurrent(0)).toBe(true);
  });

  it('a remote catalogue edit is owed, not loaded: the till keeps selling until it applies it', async () => {
    const { l, store } = await setup();
    await store.ensureLoaded();
    await l.addProduct('p-new', 'Newly Added', '6161100888888');
    store.markRemoteEdit();
    expect(store.remoteEditOwed).toBe(true);
    expect(store.isCurrent(0)).toBe(true);
    expect(store.snapshot().productsById.has('p-new')).toBe(false);

    // The cart is empty: the owed load is made.
    store.applyRemoteEdit();
    expect(store.remoteEditOwed).toBe(false);
    expect(store.isCurrent(0)).toBe(false);
    await store.ensureCurrent(0);
    expect(store.fullLoads).toBe(2);
    expect(store.snapshot().productsById.has('p-new')).toBe(true);
    expect(store.snapshot().barcodeToProductId.get('6161100888888')).toBe('p-new');
  });
});

describe('one store, several screens (review of #185)', () => {
  it('a version below the one it was loaded for never reloads; a local edit marks it stale, which always does', async () => {
    const { l, store } = await setup();
    // Another screen opened the shared store with a higher version than Sell's.
    await store.ensureCurrent(2);
    await l.addProduct('p-new', 'Quick Added', '6161100999999');
    await store.ensureCurrent(1);
    expect(store.snapshot().productsById.has('p-new')).toBe(false);
    // What every local catalogue edit now does (Quick Add included):
    store.markStale();
    await store.ensureCurrent(1);
    expect(store.snapshot().barcodeToProductId.get('6161100999999')).toBe('p-new');
  });

  it('a full load made for any reason clears an owed remote edit, unless another came during it (review NIT)', async () => {
    const { l } = await setup();
    let release: () => void = () => undefined;
    let hold: Promise<void> | null = null;
    let reading: () => void = () => undefined;
    const started = new Promise<void>((r) => (reading = r));
    const store = new PosCatalogueStore({
      getDb: async () => {
        reading();
        if (hold) await hold;
        return l.db;
      },
      createSearch: () => new MemorySearch(),
      today: () => TODAY,
    });
    await store.ensureLoaded();
    store.markRemoteEdit();
    await store.reloadAll(0); // e.g. after a void, or on another screen
    expect(store.remoteEditOwed).toBe(false);

    hold = new Promise<void>((r) => (release = r));
    const running = store.reloadAll(0);
    await started; // the load has begun reading
    store.markRemoteEdit(); // ...when another device's edit arrives: still owed afterwards
    release();
    await running;
    expect(store.remoteEditOwed).toBe(true);
  });
});

describe('only live batches (review R3-P6)', () => {
  /** Panadol with years of history: a sold-out lot, an empty recalled lot, and the lot on the shelf. */
  async function withHistory() {
    const t = await setup();
    await t.l.receive('b-old', 'p-pcm', 40, '2027-01-31');
    await t.l.sell('p-pcm', 'b-old', 40);
    await t.l.receive('b-rcl', 'p-pcm', 10, '2027-06-30');
    await t.l.sell('p-pcm', 'b-rcl', 10);
    await t.l.bus.dispatch(
      { type: 'batch.status_changed', payload: { batchId: 'b-rcl', status: 'recalled' } },
      t.l.ctx(),
    );
    return t;
  }

  it('the till loads batches holding stock and batches set aside, not sold-out history', async () => {
    const { store } = await withHistory();
    await store.ensureLoaded();
    const ids = store
      .snapshot()
      .productsById.get('p-pcm')
      ?.batches.map((b) => b.id);
    expect(ids?.sort()).toEqual(['b-pcm', 'b-rcl']);
    expect(store.snapshot().productsById.get('p-pcm')?.totalSellableBase).toBe(100);
  });

  it('a per-product refresh reads the same batches as the full load', async () => {
    const { l, store } = await withHistory();
    await store.ensureLoaded();
    await l.sell('p-pcm', 'b-pcm', 100); // the shelf lot sells out too
    await store.refreshProducts(['p-pcm']);
    const ids = store
      .snapshot()
      .productsById.get('p-pcm')
      ?.batches.map((b) => b.id);
    expect(ids).toEqual(['b-rcl']);
    await store.reloadAll(1);
    expect(
      store
        .snapshot()
        .productsById.get('p-pcm')
        ?.batches.map((b) => b.id),
    ).toEqual(ids);
  });

  it('a product whose only batch is recalled, even empty, still shows it (the till blocks it)', async () => {
    const { l, store } = await setup();
    await l.addProduct('p-x', 'Recalled Only', '6161100555555');
    await l.receive('b-x', 'p-x', 5);
    await l.sell('p-x', 'b-x', 5);
    await l.bus.dispatch(
      { type: 'batch.status_changed', payload: { batchId: 'b-x', status: 'recalled' } },
      l.ctx(),
    );
    await store.ensureLoaded();
    expect(
      store
        .snapshot()
        .productsById.get('p-x')
        ?.batches.map((b) => b.status),
    ).toEqual(['recalled']);
  });

  it('a scanned lot that has no stock is found on demand, by its number written any way', async () => {
    const { store } = await withHistory();
    await store.ensureLoaded();
    const old = await store.findBatch('p-pcm', 'b old');
    expect(old).toMatchObject({ id: 'b-old', status: 'available' });
    expect(old?.qtyBase).toBe(0);
    expect((await store.findBatch('p-pcm', 'B-RCL'))?.status).toBe('recalled');
    expect(await store.findBatch('p-pcm', 'NOPE-1')).toBeNull();
    expect(await store.findBatch('p-amx', 'B-OLD')).toBeNull(); // another product's lot
  });
});

describe('best sellers first (review R3-S5)', () => {
  /** A sale of one line of this product, as the projection holds it (read side only). */
  let saleNo = 0;
  async function recordSale(
    l: Awaited<ReturnType<typeof ledger>>,
    productId: string,
    createdAt: string,
    status = 'completed',
  ) {
    saleNo += 1;
    const id = `sale-t-${String(saleNo)}`;
    await l.db
      .insertInto('sales')
      .values({
        id,
        number: `T-${String(saleNo)}`,
        branch_id: 'br-main',
        device_id: 'dev-test',
        cashier_id: 'usr-test',
        customer_id: null,
        patient_id: null,
        channel: 'retail',
        status,
        subtotal: 400,
        discount: 0,
        tax: 0,
        total: 400,
        rounding: 0,
        created_at: createdAt,
        shift_id: null,
        efris_fdn: null,
      })
      .execute();
    await l.db
      .insertInto('sale_lines')
      .values({
        id: `${id}-1`,
        sale_id: id,
        product_id: productId,
        batch_id: null,
        unit_level: 'tablet',
        qty: 1,
        qty_base: 1,
        unit_price: 400,
        discount: 0,
        cost_base: 200,
        label_instructions: null,
        movement_id: null,
      })
      .execute();
  }

  async function twoCetirizines() {
    const t = await setup();
    await t.l.addProduct('p-alpha', 'Cetrizal', '6161100200001');
    await t.l.addProduct('p-beta', 'Cetrizal', '6161100200002');
    await t.l.receive('b-alpha', 'p-alpha', 50);
    await t.l.receive('b-beta', 'p-beta', 50);
    return t;
  }

  it('the count is rounded down to a power of two (the saved index stays reusable)', () => {
    expect([0, 1, 2, 3, 4, 7, 8, 1000].map(salesFreqOf)).toEqual([0, 1, 2, 2, 4, 4, 8, 512]);
  });

  it('among equal matches, the product sold most in the last 90 days comes first; old and voided sales do not count', async () => {
    const { l, store } = await twoCetirizines();
    for (const day of ['2026-11-20', '2026-11-21', '2026-11-22']) {
      await recordSale(l, 'p-beta', `${day}T09:00:00.000Z`);
    }
    // Alpha: many sales, but outside the 90 days or voided.
    for (let i = 0; i < 6; i += 1) await recordSale(l, 'p-alpha', '2026-05-01T09:00:00.000Z');
    for (let i = 0; i < 6; i += 1) {
      await recordSale(l, 'p-alpha', '2026-11-25T09:00:00.000Z', 'voided');
    }
    await store.ensureLoaded();
    expect(store.snapshot().productsById.get('p-alpha')?.sales90Days).toBe(0);
    expect(store.snapshot().productsById.get('p-beta')?.sales90Days).toBe(3);
    expect((await store.search('cetrizal', 5)).map((h) => h.productId).slice(0, 2)).toEqual([
      'p-beta',
      'p-alpha',
    ]);
  });

  it('a product that sells climbs as it sells: the refresh after a sale carries its frequency', async () => {
    const { l, search, store } = await twoCetirizines();
    await recordSale(l, 'p-beta', '2026-11-20T09:00:00.000Z');
    await store.ensureLoaded();
    expect((await store.search('cetrizal', 5))[0]?.productId).toBe('p-beta');
    for (let i = 0; i < 4; i += 1) await recordSale(l, 'p-alpha', '2026-11-27T09:00:00.000Z');
    await store.refreshProducts(['p-alpha']);
    expect(store.snapshot().productsById.get('p-alpha')?.sales90Days).toBe(4);
    expect(search.stockUpdates.at(-1)).toEqual([{ id: 'p-alpha', inStock: true, salesFreq: 4 }]);
    expect((await store.search('cetrizal', 5))[0]?.productId).toBe('p-alpha');
  });
});

describe('discontinued products at the till (P1c)', () => {
  it('a discontinued product leaves the catalogue and search; its barcode is answered as discontinued', async () => {
    const { l, store, search } = await setup();
    await store.ensureLoaded(0);
    expect(store.snapshot().barcodeToProductId.get('6161100123456')).toBe('p-pcm');

    await l.bus.dispatch(
      { type: 'product.discontinued', payload: { productId: 'p-pcm', reason: 'Supplier stopped' } },
      l.ctx(),
    );
    await store.reloadAll(1);
    const cat = store.snapshot();
    expect(cat.productsById.has('p-pcm')).toBe(false);
    expect(cat.barcodeToProductId.has('6161100123456')).toBe(false);
    expect(cat.discontinuedBarcodes.get('6161100123456')).toBe('Panadol');
    // other products are untouched
    expect(cat.barcodeToProductId.get('6161100777777')).toBe('p-amx');
    expect(cat.discontinuedBarcodes.has('6161100777777')).toBe(false);
    expect((await search.search('Panadol', 5)).map((h) => h.productId)).not.toContain('p-pcm');

    await l.bus.dispatch(
      { type: 'product.reactivated', payload: { productId: 'p-pcm', reason: 'Back' } },
      l.ctx(),
    );
    await store.reloadAll(2);
    expect(store.snapshot().barcodeToProductId.get('6161100123456')).toBe('p-pcm');
    expect(store.snapshot().discontinuedBarcodes.size).toBe(0);
  });
});

describe('a removed product gives its barcode to the product added again (review of #36)', () => {
  it('scanning the released code finds the new product, not a "discontinued" one', async () => {
    const { l, store } = await setup();
    await l.addProduct('p-typo', 'Amoxill', '6161100555555'); // no stock, so it has no history
    await l.bus.dispatch(
      { type: 'product.removed', payload: { productId: 'p-typo', reason: 'Typo in the name' } },
      l.ctx(),
    );
    // Added again, with the same pack barcode.
    await l.addProduct('p-amx2', 'Amoxil Right', '6161100555555');
    await store.reloadAll(1);
    const cat = store.snapshot();
    expect(cat.barcodeToProductId.get('6161100555555')).toBe('p-amx2');
    expect(cat.discontinuedBarcodes.has('6161100555555')).toBe(false);
    expect(cat.productsById.has('p-typo')).toBe(false);
  });
});
