/**
 * R1-P4: Stock Review finds a batch's shelf counts by a seek on a partial index of `ops`
 * (ledger migration 14), not by reading every stock op of the ledger, so the read stays flat as
 * the ledger grows. Made-up data only.
 */
import {
  LATEST_SCHEMA_VERSION,
  readSchemaVersion,
  runLedgerMigrations,
  type LedgerDatabase,
} from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { sql, type Kysely } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listStockReviews } from './stock-review.js';
import { addProduct, receiveBatch, setupHarness, type TestHarness } from './test-harness.js';

const INDEX = 'idx_ops_stock_count_batch';

let h: TestHarness | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  h?.close();
  h = undefined;
});

async function hasIndex(db: Kysely<LedgerDatabase>): Promise<boolean> {
  const r = await sql<{ name: string }>`SELECT name FROM pragma_index_list('ops')`.execute(db);
  return r.rows.some((row) => row.name === INDEX);
}

/** The query plan of each Stock Review counts query `run` sends. */
async function countsPlans(run: () => Promise<unknown>): Promise<string[]> {
  const plans: string[] = [];
  const execute = NodeSqliteExecutor.prototype.execute;
  vi.spyOn(NodeSqliteExecutor.prototype, 'execute').mockImplementation(async function (
    this: NodeSqliteExecutor,
    text,
    parameters,
  ) {
    if (text.includes('$.stockCount.batchId')) {
      const plan = await execute.call<
        NodeSqliteExecutor,
        [string, readonly unknown[] | undefined],
        Promise<{ rows: unknown[] }>
      >(this, `EXPLAIN QUERY PLAN ${text}`, parameters);
      plans.push((plan.rows as Array<{ detail: string }>).map((row) => row.detail).join(' | '));
    }
    return execute.call(this, text, parameters);
  });
  await run();
  vi.restoreAllMocks();
  return plans;
}

async function fixture(): Promise<TestHarness> {
  const t = await setupHarness();
  await addProduct(t, 'prod-sr', { brandName: 'Cedar Test Tablets' });
  await receiveBatch(t, {
    batchId: 'batch-1',
    productId: 'prod-sr',
    expiryDate: '2029-02-01',
    qtyBase: 10,
  });
  await receiveBatch(t, {
    batchId: 'batch-2',
    productId: 'prod-sr',
    expiryDate: '2029-04-30',
    qtyBase: 10,
  });
  return t;
}

describe('Stock Review reads shelf counts by an index (R1-P4)', () => {
  it('a new ledger has the index', async () => {
    h = await setupHarness();
    expect(await hasIndex(h.db)).toBe(true);
  });

  it('migration 14 adds it to an existing ledger, and repeating it is harmless', async () => {
    h = await fixture();
    await sql`DROP INDEX ${sql.id(INDEX)}`.execute(h.db);
    await sql`PRAGMA user_version = 13`.execute(h.db);
    // No `rebuild` is passed: the step only adds an index, so it must not ask for a replay.
    const r = await runLedgerMigrations(h.db);
    expect(r.from).toBe(13);
    // Steps 15 and 16 come after it and only add device-only tables; step 17 adds the
    // one-sale-per-number index.
    expect(r.applied).toEqual([
      expect.stringMatching(/^14: /),
      expect.stringMatching(/^15: /),
      expect.stringMatching(/^16: /),
      expect.stringMatching(/^17: /),
      expect.stringMatching(/^18: /),
    ]);
    expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION);
    expect(await hasIndex(h.db)).toBe(true);
    await sql`PRAGMA user_version = 13`.execute(h.db);
    expect((await runLedgerMigrations(h.db)).applied).toHaveLength(5);
    expect(await hasIndex(h.db)).toBe(true);
  });

  it('one batch, one product and every review each seek the index', async () => {
    h = await fixture();
    const db = h.db;
    const plans = [
      ...(await countsPlans(() => listStockReviews(db, 'batch-1'))),
      ...(await countsPlans(() => listStockReviews(db, { productId: 'prod-sr' }))),
      ...(await countsPlans(() => listStockReviews(db))),
    ];
    expect(plans).toHaveLength(3);
    for (const plan of plans) {
      expect(plan).toMatch(/SEARCH o USING INDEX idx_ops_stock_count_batch \(<expr>=\?\)/);
      expect(plan).not.toMatch(/idx_ops_type/);
    }
  });
});
