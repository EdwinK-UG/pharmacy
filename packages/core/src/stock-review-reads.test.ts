import { NodeSqliteExecutor } from '@dawa/db/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listStockReviews } from './stock-review.js';
import { planStockAdjustment } from './stock-adjustment.js';
import { addProduct, receiveBatch, setupHarness, type TestHarness } from './test-harness.js';

let h: TestHarness | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  h?.close();
});

describe('Adjust stock reads Stock Review once per product (R1-S5)', () => {
  it('checks three batch lines with one Stock Review read, not three', async () => {
    h = await setupHarness();
    await addProduct(h, 'prod-sr', { brandName: 'Cedar Test Tablets' });
    for (const [batchId, expiryDate] of [
      ['batch-1', '2029-02-01'],
      ['batch-2', '2029-04-30'],
      ['batch-3', '2029-09-30'],
    ] as const) {
      await receiveBatch(h, { batchId, productId: 'prod-sr', expiryDate, qtyBase: 10 });
    }

    // Each Stock Review read starts by scanning the ledger for shelf counts.
    const sqls: string[] = [];
    const execute = NodeSqliteExecutor.prototype.execute;
    vi.spyOn(NodeSqliteExecutor.prototype, 'execute').mockImplementation(function (
      this: NodeSqliteExecutor,
      sql,
      parameters,
    ) {
      sqls.push(sql);
      return execute.call(this, sql, parameters);
    });

    const plan = await planStockAdjustment(
      h.db,
      {
        productId: 'prod-sr',
        reason: 'counted',
        batches: ['batch-1', 'batch-2', 'batch-3'].map((batchId) => ({
          batchId,
          expectedQtyBase: 10,
          countedQtyBase: 9,
        })),
        found: [],
      },
      h.ctx({ asOfDateIso: '2027-01-01' }),
    );
    expect(plan.commands).toHaveLength(3);
    expect(sqls.filter((sql) => sql.includes('$.stockCount.batchId'))).toHaveLength(1);
  });
});

const originalExecute = NodeSqliteExecutor.prototype.execute;

/** Watches every statement; `onCountsRead` runs right after each Stock Review counts query. */
function watchStatements(
  onCountsRead: (executor: NodeSqliteExecutor, n: number) => Promise<void> = async () => {},
) {
  const log = { counts: 0, heads: 0, begins: 0 };
  vi.spyOn(NodeSqliteExecutor.prototype, 'execute').mockImplementation(async function (
    this: NodeSqliteExecutor,
    sql,
    parameters,
  ) {
    const result = await originalExecute.call(this, sql, parameters);
    if (sql.includes('max(rowid) FROM ops')) log.heads += 1;
    if (sql.includes('$.stockCount.batchId')) {
      log.counts += 1;
      await onCountsRead(this, log.counts);
    }
    return result;
  });
  const begin = NodeSqliteExecutor.prototype.beginTransaction;
  vi.spyOn(NodeSqliteExecutor.prototype, 'beginTransaction').mockImplementation(function (
    this: NodeSqliteExecutor,
  ) {
    log.begins += 1;
    return begin.call(this);
  });
  return log;
}

/** An op arriving from another till while a read is under way (a copy of the newest op). */
async function opLandsNow(executor: NodeSqliteExecutor, n: number) {
  const { rows } = await originalExecute.call<
    NodeSqliteExecutor,
    [string, unknown[]],
    Promise<{ rows: Array<{ name: string }> }>
  >(executor, 'PRAGMA table_info(ops)', []);
  const cols = rows.map((row) => row.name);
  const pick = cols.map((col) =>
    col === 'id' ? `id || '-landed-${n}'` : col === 'seq' ? `seq + ${1000 + n}` : col,
  );
  await originalExecute.call(
    executor,
    `INSERT INTO ops (${cols.join(', ')}) SELECT ${pick.join(', ')} FROM ops ORDER BY rowid DESC LIMIT 1`,
    [],
  );
}

describe('Stock Review reads without holding the till (R1-S5)', () => {
  it('reads outside a transaction, so no write lock is taken', async () => {
    h = await setupHarness();
    const log = watchStatements();
    expect(await listStockReviews(h.db)).toEqual([]);
    expect(log).toMatchObject({ counts: 1, begins: 0 });
  });

  it('reads again when an op lands while it reads', async () => {
    h = await setupHarness();
    await addProduct(h, 'prod-sr', { brandName: 'Cedar Test Tablets' });
    const log = watchStatements(async (executor, n) => {
      if (n === 1) await opLandsNow(executor, n);
    });
    await listStockReviews(h.db);
    expect(log).toMatchObject({ counts: 2, begins: 0 });
  });

  it('holds the ledger still for its last read when ops keep landing', async () => {
    h = await setupHarness();
    await addProduct(h, 'prod-sr', { brandName: 'Cedar Test Tablets' });
    const log = watchStatements(async (executor, n) => {
      if (n <= 3) await opLandsNow(executor, n);
    });
    await listStockReviews(h.db);
    expect(log).toMatchObject({ counts: 4, begins: 1 });
  });

  it('inside a transaction it reads once and does not check the ledger', async () => {
    h = await setupHarness();
    const log = watchStatements();
    await h.db.transaction().execute((trx) => listStockReviews(trx));
    expect(log).toMatchObject({ counts: 1, heads: 0, begins: 1 });
  });
});
