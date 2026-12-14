/**
 * R1-T3: what a full rebuild of the projections costs, so a slower replay cannot come back
 * unnoticed (R1-P2). A rebuild runs on upgrade, after a restore and when sync gets ops out of
 * order; on the PWA and the desktop every statement is a round trip to SQLite, so the statement
 * count is most of its time, and reading the whole ledger at once is what froze a 100k-op till.
 *
 * The first two checks are exact and run in the normal suite (no timing, so no CI noise). If the
 * count goes up, a statement has been added to applying some op type: look at what changed. Lower
 * is fine: update the number. The timed check runs alone with `pnpm test:perf`.
 *
 * Made-up products and sales only (the demo generator's synthetic catalogue).
 */
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import type { Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { generateDemoCatalogueAndSales } from './demo-generator.js';
import { rebuildProjections, REPLAY_PAGE_OPS } from './projections.js';

/** Counts the statements sent while `on`, and the most rows any one of them returned. */
class CountingExecutor extends NodeSqliteExecutor {
  on = false;
  statements = 0;
  opsPageReads = 0;
  maxRows = 0;
  override async execute<R = Record<string, unknown>>(
    sql: string,
    parameters?: readonly unknown[],
  ) {
    const result = await super.execute<R>(sql, parameters);
    if (this.on) {
      this.statements += 1;
      this.maxRows = Math.max(this.maxRows, result.rows.length);
      if (/from "ops"/.test(sql) && /\blimit\b/.test(sql)) this.opsPageReads += 1;
    }
    return result;
  }
  override beginTransaction() {
    if (this.on) this.statements += 1;
    return super.beginTransaction();
  }
  override commitTransaction() {
    if (this.on) this.statements += 1;
    return super.commitTransaction();
  }
}

/** Sales a day in the long gate's year: with 4,000 products that is 98,724 ops. */
const SALES_PER_DAY_100K = 225;

let db: Kysely<LedgerDatabase> | null = null;
afterEach(async () => {
  await db?.destroy();
  db = null;
});

async function demoLedger(
  options: Parameters<typeof generateDemoCatalogueAndSales>[1],
): Promise<{ ledger: Kysely<LedgerDatabase>; ex: CountingExecutor; ops: number }> {
  const ex = new CountingExecutor(':memory:');
  const ledger = createDawaDb<LedgerDatabase>(ex);
  db = ledger;
  await runLedgerMigrations(ledger);
  const summary = await generateDemoCatalogueAndSales(ledger, options);
  return { ledger, ex, ops: summary.totalOps };
}

describe('the cost of a full rebuild (R1-T3, R1-P2)', () => {
  it('rebuilds 2,553 ops in 9,985 statements, reading the ledger a page at a time', async () => {
    // 400 products, 60 days at about 10 sales a day: more than one page of ops.
    const { ledger, ex, ops } = await demoLedger({
      productCount: 400,
      daysOfSales: 60,
      salesPerDay: 10,
    });
    expect(ops).toBe(2_553);
    expect(ops).toBeGreaterThan(REPLAY_PAGE_OPS);

    ex.on = true;
    const { replayedOps } = await rebuildProjections(ledger);
    ex.on = false;

    expect(replayedOps).toBe(ops);
    // About 3.9 statements an op, BEGIN and COMMIT included (R1-P2 measured 9.1 before the fix).
    // One more since catalogue changes are checked again in ledger order (ADR-033): the users and
    // roles are read once for the whole rebuild, not once an op.
    expect(ex.statements).toBe(9_985);
    // Two pages of at most REPLAY_PAGE_OPS ops, and no statement returned more rows than a page:
    // memory stays one page, not the whole ledger.
    expect(ex.opsPageReads).toBe(Math.ceil(ops / REPLAY_PAGE_OPS));
    expect(ex.maxRows).toBeLessThanOrEqual(REPLAY_PAGE_OPS);
  }, 60_000);

  // A timing gate: skipped in the parallel unit run (other suites steal the CPU) and run alone by
  // `pnpm test:perf` (DAWA_PERF_CORE=1), which CI runs in its own step. The budget is about 3x a
  // local 4-CPU run (3.1-3.3 s, three runs), and is only ever tightened, never raised.
  it.skipIf(process.env['DAWA_PERF_CORE'] !== '1')(
    'perf: rebuilds a 19,790-op ledger (2,000 products, a year of sales) within 10 s',
    async () => {
      const { ledger, ex, ops } = await demoLedger({
        productCount: 2_000,
        daysOfSales: 365,
        salesPerDay: 28,
      });
      expect(ops).toBe(19_790);

      ex.on = true;
      const started = performance.now();
      const { replayedOps } = await rebuildProjections(ledger);
      const elapsedMs = performance.now() - started;
      ex.on = false;

      console.log(
        `[REBUILD_PERF] ops=${String(ops)} elapsedMs=${String(Math.round(elapsedMs))} statements=${String(ex.statements)} maxRows=${String(ex.maxRows)}`,
      );
      expect(replayedOps).toBe(ops);
      expect(ex.maxRows).toBeLessThanOrEqual(REPLAY_PAGE_OPS);
      expect(elapsedMs).toBeLessThan(10_000);
    },
    120_000,
  );

  // The long gate (R1-T3 follow-up): the size of ledger that froze a till for minutes before the
  // replay read a page at a time (R1-P2, 109k ops). It takes about a minute with its set-up, so it
  // runs only in perf.yml, alone, by `node scripts/run-core-perf.mjs --rebuild-100k`
  // (REBUILD_100K=1). Its title does not start with "perf:", so `pnpm test:perf` leaves it out.
  // The budget is in that script (REBUILD_100K_BUDGET_MS), about 3x a local 4-CPU run.
  it.skipIf(process.env['REBUILD_100K'] !== '1')(
    'rebuild 100k: rebuilds a 98,724-op ledger (4,000 products, a year of sales) a page at a time',
    async () => {
      const { ledger, ex, ops } = await demoLedger({
        productCount: 4_000,
        daysOfSales: 365,
        salesPerDay: SALES_PER_DAY_100K,
      });
      expect(ops).toBe(98_724);

      ex.on = true;
      const started = performance.now();
      const { replayedOps } = await rebuildProjections(ledger);
      const elapsedMs = performance.now() - started;
      ex.on = false;

      console.log(
        `[REBUILD_100K] ops=${String(ops)} elapsedMs=${String(Math.round(elapsedMs))} statements=${String(ex.statements)} maxRows=${String(ex.maxRows)}`,
      );
      expect(replayedOps).toBe(ops);
      expect(ex.opsPageReads).toBe(Math.ceil(ops / REPLAY_PAGE_OPS));
      expect(ex.maxRows).toBeLessThanOrEqual(REPLAY_PAGE_OPS);
    },
    600_000,
  );
});
