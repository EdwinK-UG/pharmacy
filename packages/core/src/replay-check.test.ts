/**
 * The full check replays every op and compares the tables with what the ops give. Made-up data
 * only (the demo generator).
 */
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { sql, type Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { generateDemoCatalogueAndSales } from './demo-generator.js';
import { checkProjectionsAgainstOps } from './replay-check.js';

const open: Kysely<LedgerDatabase>[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.destroy();
});

async function demoLedger(): Promise<Kysely<LedgerDatabase>> {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  open.push(db);
  await runLedgerMigrations(db);
  await generateDemoCatalogueAndSales(db, { productCount: 20, daysOfSales: 5, salesPerDay: 4 });
  return db;
}

const firstSale = async (db: Kysely<LedgerDatabase>) =>
  db.selectFrom('sales').select(['id', 'total']).orderBy('id').executeTakeFirstOrThrow();

describe('checkProjectionsAgainstOps', () => {
  it('finds nothing on a ledger written only through ops', async () => {
    const db = await demoLedger();
    const report = await checkProjectionsAgainstOps(db);
    expect(report.differences).toEqual([]);
    expect(report.valid).toBe(true);
    expect(report.replayedOps).toBeGreaterThan(0);
  });

  it('reports a sale row that differs from what its records give', async () => {
    const db = await demoLedger();
    const sale = await firstSale(db);
    await sql`UPDATE sales SET total = ${sale.total - 1000} WHERE id = ${sale.id}`.execute(db);

    const report = await checkProjectionsAgainstOps(db);
    expect(report.valid).toBe(false);
    expect(report.differences).toEqual([{ table: 'sales', missingRows: 1, unexplainedRows: 1 }]);
    // the check changed nothing: the edited row is still there
    expect((await firstSale(db)).total).toBe(sale.total - 1000);
  });

  it('reports payment rows that its records give but the table lacks', async () => {
    const db = await demoLedger();
    const sale = await firstSale(db);
    await sql`DELETE FROM payments WHERE sale_id = ${sale.id}`.execute(db);
    const report = await checkProjectionsAgainstOps(db);
    const payments = report.differences.find((d) => d.table === 'payments');
    expect(payments?.missingRows).toBeGreaterThan(0);
    expect(payments?.unexplainedRows).toBe(0);
    // the live table keeps what was done to it
    const left = await db
      .selectFrom('payments')
      .select('id')
      .where('sale_id', '=', sale.id)
      .execute();
    expect(left).toEqual([]);
  });

  it('leaves no copy tables behind', async () => {
    const db = await demoLedger();
    await checkProjectionsAgainstOps(db);
    const temps = await sql<{ name: string }>`SELECT name FROM sqlite_temp_master`.execute(db);
    expect(temps.rows).toEqual([]);
  });
});
