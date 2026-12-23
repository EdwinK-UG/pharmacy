import {
  baseQty,
  batchNosEqual,
  isNonMedicine,
  checkBatchSellable,
  toKampalaIsoDate,
  ugx,
  type BatchCandidate,
  type BatchStatus,
} from '@dawa/core';
import type { IndexedProduct, SearchHit } from '@dawa/search';
import { perfMark } from '../perf-marks.js';
import type { DawaLedgerDb } from '../db/client.js';
import type { PosProductRecord, PosUnitOption } from './RetailPos.js';
import type { PosSearchWorkerPayload, PosSearchWorkerResponse } from './pos-search.worker.js';

/**
 * The POS catalogue and its search index as an APP-LEVEL service (final review B, item 3).
 *
 * Before, `RetailPos` loaded every product, unit, barcode, batch and stock level, and rebuilt the
 * search worker, each time it was mounted (every switch of desk) and after every sale. Now:
 *  - the load starts when the ledger opens (`startPosCatalogue`, called from the background
 *    services above the sign-in), so it runs while the cashier types the PIN and the screen is
 *    ready as soon as they are signed in;
 *  - the search worker and its index live for the whole session: a desk switch rebuilds nothing;
 *  - after a sale only the products sold are re-read (`refreshProducts`), and the stock on screen
 *    is updated the same instant (`applySold`), so the next scan never waits for the database.
 */

type Db = DawaLedgerDb;

export interface PosCatalogue {
  productsById: ReadonlyMap<string, PosProductRecord>;
  /** Barcodes of ACTIVE products only. */
  barcodeToProductId: ReadonlyMap<string, string>;
  /**
   * Barcodes of discontinued products, with the product's name: a scan of one of these
   * says "discontinued product" instead of selling it or claiming the barcode is unknown (P1c).
   */
  discontinuedBarcodes: ReadonlyMap<string, string>;
}

/** Where the search index lives (a Web Worker in the app, in memory in tests). */
export interface SearchPort {
  /** Start restoring a saved index in the background (optional; the build below falls back safely). */
  restore?(): void;
  build(products: IndexedProduct[]): Promise<void>;
  /** In-stock flags, and (after a sale) the products' sales frequency (see `salesFreqOf`). */
  updateStock(updates: Array<{ id: string; inStock: boolean; salesFreq?: number }>): Promise<void>;
  search(query: string, limit: number): Promise<SearchHit[]>;
  dispose(): void;
}

const EMPTY: PosCatalogue = {
  productsById: new Map(),
  barcodeToProductId: new Map(),
  discontinuedBarcodes: new Map(),
};
const ID_CHUNK = 400;

function chunk<T>(xs: readonly T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/**
 * Batches with their stock level, one row per batch (`stock_levels.batch_id` is its primary key),
 * in one read: half the rows to move and decode compared with two reads and a map.
 */
function batchesWithStock(db: Db) {
  return db
    .selectFrom('batches as b')
    .leftJoin('stock_levels as s', 's.batch_id', 'b.id')
    .select([
      'b.id',
      'b.product_id',
      'b.batch_no',
      'b.expiry_date',
      'b.status',
      'b.cost_per_base_unit',
      's.qty_base',
    ])
    .orderBy('b.id', 'asc');
}
type BatchRow = Awaited<ReturnType<ReturnType<typeof batchesWithStock>['execute']>>[number];

/**
 * The batches the till works from: those holding stock, plus any batch set aside by hand
 * (recalled, quarantined, damaged, marked expired), which are few and keep "all stock of X is
 * recalled" exact. Not the years of sold-out deliveries (review R3-P6): the rows read at start and
 * on every refresh are bounded by the stock on the shelf, not by history. A scanned GS1 lot that
 * is not here is looked up on demand (`findBatch`). The same query serves the full load and the
 * per-product refresh, so the two always agree.
 */
function liveBatches(db: Db) {
  return batchesWithStock(db).where((eb) =>
    eb.or([eb('s.qty_base', '>', 0), eb('b.status', '!=', 'available')]),
  );
}

function batchCandidate(b: BatchRow): BatchCandidate {
  return {
    id: b.id,
    productId: b.product_id,
    batchNo: b.batch_no,
    expiryDate: b.expiry_date,
    status: b.status as BatchStatus,
    qtyBase: baseQty(b.qty_base ?? 0),
    costPerBaseUnit: ugx(b.cost_per_base_unit),
  };
}

function sellableBase(batches: readonly BatchCandidate[], todayIso: string): number {
  return batches
    .filter((b) => checkBatchSellable(b, todayIso).sellable)
    .reduce((acc, b) => acc + (b.qtyBase as number), 0);
}

/** How far back the search's "best seller" ranking looks (review R3-S5). */
const SALES_FREQ_DAYS = 90;

/**
 * How many sales (not voided) included each product in the last 90 days: the search ranks a best
 * seller first among equal text matches (PLAN §4.2, review R3-S5). Sales, not base units: 1 bottle
 * and 100 tablets are both one sale at the counter. One grouped query (sales are indexed by date).
 */
async function salesPerProduct(
  db: Db,
  todayIso: string,
  productIds?: readonly string[],
): Promise<Map<string, number>> {
  const since = new Date(
    Date.parse(`${todayIso}T00:00:00.000Z`) - SALES_FREQ_DAYS * 86_400_000,
  ).toISOString();
  const rows = productIds
    ? // A few products (the refresh after a sale): from their lines (indexed by product).
      await db
        .selectFrom('sale_lines as l')
        .innerJoin('sales as s', 's.id', 'l.sale_id')
        .select((eb) => ['l.product_id', eb.fn.count<number>('l.sale_id').distinct().as('n')])
        .where('l.product_id', 'in', productIds)
        .where('s.created_at', '>=', since)
        .where('s.status', '!=', 'voided')
        .groupBy('l.product_id')
        .execute()
    : // Every product (the full load): from the last 90 days of sales (indexed by date), then
      // their lines. A CROSS JOIN keeps SQLite from starting at every line ever sold instead:
      // 15 ms rather than 210 ms on two years at 100 sales a day (measured in the PR).
      await db
        .selectFrom('sales as s')
        .crossJoin('sale_lines as l')
        .whereRef('l.sale_id', '=', 's.id')
        .select((eb) => ['l.product_id', eb.fn.count<number>('l.sale_id').distinct().as('n')])
        .where('s.created_at', '>=', since)
        .where('s.status', '!=', 'voided')
        .groupBy('l.product_id')
        .execute();
  return new Map(rows.map((r) => [r.product_id, Number(r.n)]));
}

/**
 * The frequency the search index is given: the count rounded down to a power of two (0, 1, 2, 4,
 * 8...). The ranking already reads it on a log scale, and the saved index (whose fingerprint
 * includes it) stays reusable from one start to the next until a product moves a whole step.
 */
export function salesFreqOf(sales: number): number {
  return sales < 1 ? 0 : 2 ** Math.floor(Math.log2(sales));
}

/** Everything the POS shows and searches, from the database, for ALL products. */
export async function loadWholeCatalogue(
  db: Db,
  todayIso: string,
): Promise<{ catalogue: PosCatalogue; searchable: IndexedProduct[] }> {
  // Only the columns the POS reads: the rows cross from the SQLite worker by structured clone and
  // are decoded on the main thread, so unused columns cost start-up time on a 20,000-product shelf.
  const [products, generics, units, barcodes, batches, inactive, sales] = await Promise.all([
    db
      .selectFrom('products')
      .select([
        'id',
        'brand_name',
        'generic_id',
        'strength_value',
        'strength_unit',
        'dosage_form',
        'reg_class',
        'kind',
      ])
      .where('active', '=', 1)
      .execute(),
    db.selectFrom('generics').select(['id', 'inn_name', 'synonyms']).execute(),
    db
      .selectFrom('product_units')
      .select(['product_id', 'level', 'name', 'base_qty', 'sell_price', 'splittable'])
      .execute(),
    db.selectFrom('product_barcodes').select(['code', 'product_id']).execute(),
    // Same query as `loadBatchesOf`, so an incremental refresh equals a full load.
    liveBatches(db).execute(),
    // Discontinued products (a removed one has no barcodes left): only their names, to answer a scan of their barcode.
    db
      .selectFrom('products')
      .select(['id', 'brand_name'])
      .where('lifecycle', '=', 'discontinued')
      .execute(),
    salesPerProduct(db, todayIso),
  ]);

  const inactiveName = new Map(inactive.map((p) => [p.id, p.brand_name]));
  const genericMap = new Map(generics.map((g) => [g.id, g]));
  const bcMap = new Map<string, string>();
  const barcodesByProduct = new Map<string, string[]>();
  const discontinuedBarcodes = new Map<string, string>();
  for (const bc of barcodes) {
    const off = inactiveName.get(bc.product_id);
    if (off !== undefined) {
      discontinuedBarcodes.set(bc.code, off);
      continue;
    }
    bcMap.set(bc.code, bc.product_id);
    const list = barcodesByProduct.get(bc.product_id) ?? [];
    list.push(bc.code);
    barcodesByProduct.set(bc.product_id, list);
  }
  const unitsByProduct = new Map<string, PosUnitOption[]>();
  for (const u of units) {
    const list = unitsByProduct.get(u.product_id) ?? [];
    list.push({
      level: u.level,
      name: u.name,
      baseQty: u.base_qty,
      sellPriceUgx: u.sell_price,
      splittable: u.splittable === 1,
    });
    unitsByProduct.set(u.product_id, list);
  }
  for (const list of unitsByProduct.values()) list.sort((a, b) => b.baseQty - a.baseQty);
  const batchesByProduct = new Map<string, BatchCandidate[]>();
  for (const b of batches) {
    const list = batchesByProduct.get(b.product_id) ?? [];
    list.push(batchCandidate(b));
    batchesByProduct.set(b.product_id, list);
  }

  const productsById = new Map<string, PosProductRecord>();
  const searchable: IndexedProduct[] = [];
  const strings = new Map<string, string>();
  function intern(value: string) {
    const existing = strings.get(value);
    if (existing !== undefined) return existing;
    strings.set(value, value);
    return value;
  }
  for (const p of products) {
    const gen = p.generic_id ? genericMap.get(p.generic_id) : undefined;
    const synonyms = gen ? (JSON.parse(gen.synonyms) as string[]) : [];
    const pBarcodes = barcodesByProduct.get(p.id) ?? [];
    const pBatches = batchesByProduct.get(p.id) ?? [];
    const totalSellableBase = sellableBase(pBatches, todayIso);
    productsById.set(p.id, {
      id: p.id,
      brandName: p.brand_name,
      genericId: p.generic_id,
      genericName: gen?.inn_name ?? '',
      synonyms,
      strengthValue: intern(p.strength_value ?? ''),
      strengthUnit: intern(p.strength_unit ?? ''),
      dosageForm: intern(p.dosage_form ?? (isNonMedicine(p.kind) ? '' : 'tablet')),
      kind: p.kind,
      regClass: p.reg_class,
      units: unitsByProduct.get(p.id) ?? [],
      barcodes: pBarcodes,
      batches: pBatches,
      totalSellableBase,
      sales90Days: sales.get(p.id) ?? 0,
    });
    searchable.push({
      id: p.id,
      brandName: p.brand_name,
      genericName: gen?.inn_name ?? p.brand_name,
      synonyms,
      strength: intern(p.strength_value ? `${p.strength_value}${p.strength_unit ?? ''}` : ''),
      dosageForm: intern(p.dosage_form ?? (isNonMedicine(p.kind) ? '' : 'tablet')),
      barcodes: pBarcodes,
      inStock: totalSellableBase > 0,
      salesFreq: salesFreqOf(sales.get(p.id) ?? 0),
    });
  }
  return {
    catalogue: { productsById, barcodeToProductId: bcMap, discontinuedBarcodes },
    searchable,
  };
}

/** The batches (with their stock) of just these products. */
async function loadBatchesOf(
  db: Db,
  productIds: readonly string[],
): Promise<Map<string, BatchCandidate[]>> {
  const out = new Map<string, BatchCandidate[]>();
  for (const ids of chunk(productIds, ID_CHUNK)) {
    const batches = await liveBatches(db).where('b.product_id', 'in', ids).execute();
    for (const b of batches) {
      const list = out.get(b.product_id) ?? [];
      list.push(batchCandidate(b));
      out.set(b.product_id, list);
    }
  }
  return out;
}

export interface SoldLine {
  productId: string;
  batchId: string | null;
  /** Quantity in base units that left the shelf. */
  qtyBase: number;
}

export class PosCatalogueStore {
  private current: PosCatalogue = EMPTY;
  private loading: Promise<PosCatalogue> | null = null;
  /** Bumps on every change; `useSyncExternalStore` reads `snapshot()` which changes with it. */
  private readonly listeners = new Set<() => void>();
  /** The last catalogue version (AppShell's counter) a full load was made for. */
  private fullFor = -1;
  private revision = 0;
  private loadedRevision = 0;
  private search_: SearchPort | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  /** Full loads made in this session (tests and measurements: a remote sale must not cause one). */
  private fullLoadCount = 0;
  /** Another device edited the catalogue: a full load is owed, at a moment with no cart open. */
  private remoteEdit = false;
  /** Counts `markRemoteEdit` calls: a full load clears the owed one only if none came during it. */
  private remoteEditSeq = 0;

  constructor(
    private readonly deps: {
      getDb: () => Promise<Db>;
      createSearch: (onFailure: () => void) => SearchPort;
      today?: () => string;
    },
  ) {}

  private today(): string {
    return (this.deps.today ?? (() => toKampalaIsoDate(Date.now())))();
  }

  private port(): SearchPort {
    if (!this.search_) {
      const port = this.deps.createSearch(() => this.discardSearch(port));
      this.search_ = port;
    }
    return this.search_;
  }

  private discardSearch(port: SearchPort): void {
    if (this.search_ !== port) return;
    this.search_ = null;
    this.markStale();
    port.dispose();
  }

  private set(next: PosCatalogue): void {
    this.current = next;
    for (const l of [...this.listeners]) l();
  }

  /** The catalogue as it is now (empty until the first load finishes). Stable between changes. */
  snapshot = (): PosCatalogue => this.current;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Serialises loads and refreshes, so two of them never interleave their writes. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async loadAll(version: number): Promise<PosCatalogue> {
    // A change that lands during the read must also reach the next snapshot.
    const revision = this.revision;
    const remoteEditSeq = this.remoteEditSeq;
    const db = await this.deps.getDb();
    perfMark('catalogue-load-start');
    // The saved search index (if any) is restored and built in the search worker WHILE the database
    // is read below; `build` then keeps it only if the documents read are identical (PERF1). Worth
    // it only when the worker can really run beside the main thread (measured: it saves 50 to
    // 100 ms on 4+ threads and costs about as much on one busy core).
    const port = this.port();
    if ((navigator.hardwareConcurrency ?? 1) >= 4) port.restore?.();
    const { catalogue, searchable } = await loadWholeCatalogue(db, this.today());
    perfMark('catalogue-read');
    try {
      await port.build(searchable);
    } catch (error) {
      this.discardSearch(port);
      throw error;
    }
    perfMark('index-built');
    this.fullLoadCount += 1;
    this.fullFor = version;
    this.loadedRevision = revision;
    // This load read every remote edit made before it started: none is owed any more.
    if (this.remoteEditSeq === remoteEditSeq) this.remoteEdit = false;
    this.set(catalogue);
    return catalogue;
  }

  /**
   * Starts the first load or joins an ongoing one. A failed load is forgotten so the next call
   * can retry.
   */
  ensureLoaded(version = 0): Promise<PosCatalogue> {
    return (
      this.loading ?? (this.fullFor < 0 ? this.reloadAll(version) : Promise.resolve(this.current))
    );
  }

  /**
   * Called by the POS screen with the app's catalogue version: loads when nothing was loaded yet,
   * and reloads in full only when the catalogue was edited since the last full load (a product
   * added, a price changed). Mounting the screen again with the same version does nothing.
   */
  async ensureCurrent(version: number): Promise<PosCatalogue> {
    while (!this.isCurrent(version)) {
      await (this.loading ?? this.reloadAll(Math.max(version, this.fullFor)));
    }
    return this.current;
  }

  isCurrent(version: number): boolean {
    return this.loading === null && version <= this.fullFor && !this.isStale;
  }

  /**
   * Stock moved outside the POS (a wholesale invoice or return, which share this stock pool): the
   * numbers held here are no longer true. The next time the POS screen opens, or the next sale fails
   * for stock, it reads everything again. Cheap to call; reads nothing now.
   */
  markStale(): void {
    this.revision += 1;
  }

  get isStale(): boolean {
    return this.revision !== this.loadedRevision;
  }

  /** How many full loads this session has made. */
  get fullLoads(): number {
    return this.fullLoadCount;
  }

  /**
   * Another device edited the catalogue (a product, a unit or price, a barcode, a generic). The
   * snapshot stays in use, so a cart in progress keeps selling (the command bus checks stock and
   * the product again when the sale is written); the full load is owed until `applyRemoteEdit`,
   * which the Sell screen calls when its cart is empty (review R3-M4).
   */
  markRemoteEdit(): void {
    this.remoteEdit = true;
    this.remoteEditSeq += 1;
  }

  get remoteEditOwed(): boolean {
    return this.remoteEdit;
  }

  /** Makes the owed full load due now: the next `ensureCurrent` reads everything again. */
  applyRemoteEdit(): void {
    if (!this.remoteEdit) return;
    this.remoteEdit = false;
    this.markStale();
  }

  /**
   * Another device moved stock (a sale, a receipt, a count, a status change): only the products it
   * names, and the products of the batches it names, are read again. A full load of a 20,000-product
   * shelf took 1.5 to 2 s and held up every scan (review R3-M4); this is one query per 400 products.
   */
  async refreshStock(change: {
    productIds: readonly string[];
    batchIds: readonly string[];
  }): Promise<PosCatalogue> {
    const ids = new Set(change.productIds);
    if (change.batchIds.length > 0) {
      const db = await this.deps.getDb();
      for (const batch of chunk([...new Set(change.batchIds)], ID_CHUNK)) {
        const rows = await db
          .selectFrom('batches')
          .select('product_id')
          .where('id', 'in', batch)
          .execute();
        for (const r of rows) ids.add(r.product_id);
      }
    }
    return this.refreshProducts([...ids]);
  }

  /** Reads everything again (after a catalogue edit, a void or a refund). */
  reloadAll(version = Math.max(this.fullFor, 0)): Promise<PosCatalogue> {
    const p = this.enqueue(() => this.loadAll(version));
    this.loading = p;
    const finished = () => {
      if (this.loading === p) this.loading = null;
    };
    void p.then(finished, finished);
    return p;
  }

  /**
   * Updates stock on screen at once for what a sale just took, before the database is asked. The
   * database stays the truth: `refreshProducts` follows and replaces these numbers.
   */
  applySold(lines: readonly SoldLine[]): void {
    if (lines.length === 0) return;
    const today = this.today();
    const next = new Map(this.current.productsById);
    const touched = new Set<string>();
    for (const l of lines) {
      const prod = next.get(l.productId);
      if (!prod || l.batchId === null) continue;
      const batches = prod.batches.map((b) =>
        b.id === l.batchId
          ? { ...b, qtyBase: baseQty(Math.max(0, (b.qtyBase as number) - l.qtyBase)) }
          : b,
      );
      next.set(l.productId, { ...prod, batches, totalSellableBase: sellableBase(batches, today) });
      touched.add(l.productId);
    }
    if (touched.size === 0) return;
    this.set({ ...this.current, productsById: next });
    void this.pushStock(next, [...touched]);
  }

  private pushStock(
    map: ReadonlyMap<string, PosProductRecord>,
    ids: readonly string[],
    sales?: ReadonlyMap<string, number>,
  ): Promise<void> {
    return (
      this.search_
        ?.updateStock(
          ids.map((id) => ({
            id,
            inStock: (map.get(id)?.totalSellableBase ?? 0) > 0,
            ...(sales ? { salesFreq: salesFreqOf(sales.get(id) ?? 0) } : {}),
          })),
        )
        .catch(() => undefined) ?? Promise.resolve()
    );
  }

  /**
   * Re-reads only these products' batches and stock (units, barcodes and names are unchanged by a
   * sale) and tells the search index which of them are in stock. Cheap: it does not touch the
   * rest of the catalogue, however large.
   */
  refreshProducts(productIds: readonly string[]): Promise<PosCatalogue> {
    const ids = [...new Set(productIds)];
    if (ids.length === 0) return Promise.resolve(this.current);
    return this.enqueue(async () => {
      const db = await this.deps.getDb();
      const today = this.today();
      const batches = await loadBatchesOf(db, ids);
      // Their sales too: a product that just sold climbs the search as it does (review R3-S5).
      const sales = new Map<string, number>();
      for (const part of chunk(ids, ID_CHUNK)) {
        for (const [id, n] of await salesPerProduct(db, today, part)) sales.set(id, n);
      }
      const next = new Map(this.current.productsById);
      for (const id of ids) {
        const prod = next.get(id);
        if (!prod) continue;
        const b = batches.get(id) ?? [];
        next.set(id, {
          ...prod,
          batches: b,
          totalSellableBase: sellableBase(b, today),
          sales90Days: sales.get(id) ?? 0,
        });
      }
      this.set({ ...this.current, productsById: next });
      await this.pushStock(next, ids, sales);
      return this.current;
    });
  }

  /**
   * A batch of this product by its number (as printed on the pack, compared the forgiving way),
   * from the database: for a scanned GS1 lot that the snapshot does not hold because it has no
   * stock (review R3-P6). Null when the product has no batch of that number.
   */
  async findBatch(productId: string, batchNo: string): Promise<BatchCandidate | null> {
    const db = await this.deps.getDb();
    const rows = await batchesWithStock(db).where('b.product_id', '=', productId).execute();
    const row = rows.find((b) => batchNosEqual(b.batch_no, batchNo));
    return row ? batchCandidate(row) : null;
  }

  search(query: string, limit: number): Promise<SearchHit[]> {
    return this.port().search(query, limit);
  }

  dispose(): void {
    this.search_?.dispose();
    this.search_ = null;
    this.loading = null;
    this.fullFor = -1;
    this.remoteEdit = false;
    this.loadedRevision = this.revision;
    this.current = EMPTY;
  }
}

/** The search index in a dedicated Web Worker (PLAN §4.1, ADR-003), created on first use. */
export function createWorkerSearchPort(onFailure: () => void = () => undefined): SearchPort {
  const worker = new Worker(new URL('./pos-search.worker.ts', import.meta.url), { type: 'module' });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextId = 1;
  let closed: Error | undefined;
  const close = (error: Error) => {
    if (closed) return;
    closed = error;
    worker.terminate();
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };
  const fail = () => {
    if (closed) return;
    close(new Error('The search worker could not load or stopped responding.'));
    onFailure();
  };
  worker.addEventListener('error', fail);
  worker.addEventListener('messageerror', fail);
  worker.addEventListener('message', (ev: MessageEvent<PosSearchWorkerResponse>) => {
    const msg = ev.data;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.data);
    else entry.reject(new Error(msg.error));
  });
  const call = <T>(req: PosSearchWorkerPayload): Promise<T> => {
    if (closed) return Promise.reject(closed);
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: (v) => resolve(v as T), reject });
      try {
        worker.postMessage({ ...req, id });
      } catch {
        fail();
      }
    });
  };
  return {
    restore: () => void call({ kind: 'restore' }).catch(() => undefined),
    build: async (products) => void (await call({ kind: 'build', products })),
    updateStock: async (updates) => void (await call({ kind: 'updateStock', updates })),
    search: (query, limit) => call<SearchHit[]>({ kind: 'search', query, limit }),
    dispose: () => close(new Error('The search worker was closed.')),
  };
}
