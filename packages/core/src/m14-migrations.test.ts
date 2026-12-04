import {
  LATEST_SCHEMA_VERSION,
  LEDGER_MIGRATIONS,
  readSchemaVersion,
  runLedgerMigrations,
  type LedgerMigration,
} from '@dawa/db';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { rebuildProjections } from './projections.js';
import { addProduct, openTestShift, setupHarness, type TestHarness } from './test-harness.js';

/** M14 (ADR-013): the schema version, ordered transactional migrations, and the M13 carry-over. */

const hasTable = async (h: TestHarness, name: string): Promise<boolean> =>
  (
    await sql<{
      n: number;
    }>`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ${name}`.execute(
      h.db,
    )
  ).rows[0]?.n === 1;

const setVersion = async (h: TestHarness, v: number): Promise<void> => {
  await sql.raw(`PRAGMA user_version = ${v}`).execute(h.db);
};

describe('M14 schema versioning', () => {
  it('a new database ends at the latest version and a second start applies nothing', async () => {
    const h = await setupHarness();
    try {
      expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION);
      expect(LATEST_SCHEMA_VERSION).toBe(LEDGER_MIGRATIONS.length);
      const again = await runLedgerMigrations(h.db);
      expect(again).toEqual({
        from: LATEST_SCHEMA_VERSION,
        to: LATEST_SCHEMA_VERSION,
        applied: [],
      });
    } finally {
      h.close();
    }
  });

  it('adopts a database written before versioning existed (version 0, tables and data present)', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p1', { brandName: 'Keep me' });
      await setVersion(h, 0);
      const r = await runLedgerMigrations(h.db, {
        rebuild: async (d) => void (await rebuildProjections(d)),
      }); // migration 4 replays the ops
      expect(r.from).toBe(0);
      expect(r.applied).toHaveLength(LEDGER_MIGRATIONS.length);
      expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION);
      const rows = await h.db.selectFrom('products').select('brand_name').execute();
      expect(rows.map((x) => x.brand_name)).toEqual(['Keep me']);
    } finally {
      h.close();
    }
  });

  it('refuses a database newer than the app, and leaves it untouched', async () => {
    const h = await setupHarness();
    try {
      await setVersion(h, LATEST_SCHEMA_VERSION + 1);
      await expect(runLedgerMigrations(h.db)).rejects.toThrow(/newer than this app/);
      expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION + 1);
    } finally {
      h.close();
    }
  });

  it('rejects a migration list that is not numbered 1..n', async () => {
    const h = await setupHarness();
    try {
      const bad: LedgerMigration[] = [
        { id: 1, name: 'a', up: () => Promise.resolve() },
        { id: 3, name: 'c', up: () => Promise.resolve() },
      ];
      await expect(runLedgerMigrations(h.db, { migrations: bad })).rejects.toThrow(/numbered/);
    } finally {
      h.close();
    }
  });

  it('a step that fails rolls back its own changes AND its version; a rerun completes it', async () => {
    const h = await setupHarness();
    try {
      let fail = true;
      const next: LedgerMigration = {
        id: LATEST_SCHEMA_VERSION + 1,
        name: 'test: new table, then fail',
        up: async (trx) => {
          await sql`CREATE TABLE IF NOT EXISTS m14_probe (id TEXT PRIMARY KEY NOT NULL)`.execute(
            trx,
          );
          await sql`INSERT OR IGNORE INTO m14_probe VALUES ('x')`.execute(trx);
          if (fail) throw new Error('power cut');
        },
      };
      const list = [...LEDGER_MIGRATIONS, next];
      await expect(runLedgerMigrations(h.db, { migrations: list })).rejects.toThrow('power cut');
      expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION);
      expect(await hasTable(h, 'm14_probe')).toBe(false);
      fail = false;
      const r = await runLedgerMigrations(h.db, { migrations: list });
      expect(r.applied).toHaveLength(1);
      expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION + 1);
      expect(await hasTable(h, 'm14_probe')).toBe(true);
    } finally {
      h.close();
    }
  });

  it('a migration that changes projections is recorded only after the rebuild, and repeats if it never finished', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p1', { brandName: 'Zinc' });
      const step: LedgerMigration = {
        id: LATEST_SCHEMA_VERSION + 1,
        name: 'test: projection change',
        rebuildProjections: true,
        up: async (trx) => {
          await sql`CREATE TABLE IF NOT EXISTS m14_probe (id TEXT PRIMARY KEY NOT NULL)`.execute(
            trx,
          );
        },
      };
      const list = [...LEDGER_MIGRATIONS, step];
      // no rebuild function given: refused outright
      await expect(runLedgerMigrations(h.db, { migrations: list })).rejects.toThrow(/rebuild/);
      expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION);

      // the rebuild is cut short: the version is NOT recorded
      await expect(
        runLedgerMigrations(h.db, {
          migrations: list,
          rebuild: () => Promise.reject(new Error('power cut')),
        }),
      ).rejects.toThrow('power cut');
      expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION);

      // the next start repeats the step and the rebuild, and then records it
      let rebuilt = 0;
      await runLedgerMigrations(h.db, {
        migrations: list,
        rebuild: async (d) => {
          rebuilt += 1;
          await rebuildProjections(d);
        },
      });
      expect(rebuilt).toBe(1);
      expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION + 1);
      const rows = await h.db.selectFrom('products').select('brand_name').execute();
      expect(rows.map((x) => x.brand_name)).toEqual(['Zinc']);
    } finally {
      h.close();
    }
  });
});

describe('M14 carry-over: sale_lines.movement_id ALTER and backfill are one atomic step', () => {
  async function seedTwoNoStockLines(h: TestHarness): Promise<void> {
    await addProduct(h, 'pn', { brandName: 'Zinc' });
    await openTestShift(h, 'shift-t', 0, 'usr-a'); // a sale needs an open shift
    // ONE sale holding TWO no-stock lines of the same product: the old date-and-count guess could
    // not tell them apart and left both unlinked.
    const line = (n: number) => ({
      lineId: `ln-${n}`,
      movementId: `mov-${n}`,
      productId: 'pn',
      batchId: null,
      unitLevel: 'tablet',
      qty: 2 + n,
      qtyBase: 2 + n,
      unitPriceUgx: 400,
      discountUgx: 0,
      costBaseUgx: 0,
    });
    await h.bus.dispatch(
      {
        type: 'sale.completed',
        payload: {
          saleId: 'sale-1',
          number: 'RCP-N-1',
          channel: 'retail',
          cashierId: 'usr-a',
          shiftId: 'shift-t',
          subtotalUgx: 2_800,
          discountUgx: 0,
          taxUgx: 0,
          totalUgx: 2_800,
          roundingUgx: 0,
          createdAt: '2026-11-20T08:00:00Z',
          lines: [line(1), line(2)],
          payments: [{ paymentId: 'pay-1', method: 'cash', amountUgx: 2_800 }],
        },
      },
      h.ctx({ actorUserId: 'usr-a' }),
    );
  }

  const links = async (h: TestHarness) =>
    h.db.selectFrom('sale_lines').select(['id', 'movement_id']).orderBy('id').execute();

  it('links every old line exactly, including two like lines in one sale', async () => {
    const h = await setupHarness();
    try {
      await seedTwoNoStockLines(h);
      await sql`DROP INDEX idx_sale_lines_movement`.execute(h.db);
      await sql`ALTER TABLE sale_lines DROP COLUMN movement_id`.execute(h.db);
      await setVersion(h, 2);
      await runLedgerMigrations(h.db, { rebuild: async (d) => void (await rebuildProjections(d)) });
      expect(await links(h)).toEqual([
        { id: 'ln-1', movement_id: 'mov-1' },
        { id: 'ln-2', movement_id: 'mov-2' },
      ]);
      expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION);
    } finally {
      h.close();
    }
  });

  it('a power cut during the backfill leaves NO column (the ALTER rolls back with it), and a rerun finishes', async () => {
    const h = await setupHarness();
    try {
      await seedTwoNoStockLines(h);
      await sql`DROP INDEX idx_sale_lines_movement`.execute(h.db);
      await sql`ALTER TABLE sale_lines DROP COLUMN movement_id`.execute(h.db);
      await setVersion(h, 2);
      // The backfill's UPDATE fails part way, as a power cut would stop it.
      await sql`CREATE TRIGGER m14_cut BEFORE UPDATE ON sale_lines
                BEGIN SELECT RAISE(ABORT, 'power cut'); END`.execute(h.db);
      await expect(runLedgerMigrations(h.db)).rejects.toThrow('power cut');
      const cols = await sql<{ name: string }>`PRAGMA table_info(sale_lines)`.execute(h.db);
      expect(cols.rows.some((c) => c.name === 'movement_id')).toBe(false);
      expect(await readSchemaVersion(h.db)).toBe(2);

      await sql`DROP TRIGGER m14_cut`.execute(h.db);
      await runLedgerMigrations(h.db, { rebuild: async (d) => void (await rebuildProjections(d)) });
      expect(await links(h)).toEqual([
        { id: 'ln-1', movement_id: 'mov-1' },
        { id: 'ln-2', movement_id: 'mov-2' },
      ]);
    } finally {
      h.close();
    }
  });

  it('a rebuild from the ops gives the same links as the backfill', async () => {
    const h = await setupHarness();
    try {
      await seedTwoNoStockLines(h);
      const before = await links(h);
      await rebuildProjections(h.db);
      expect(await links(h)).toEqual(before);
    } finally {
      h.close();
    }
  });

  it('a PT1 preview database at version 10 (prescriptions, no sync tables) still gets the sync tables', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p1', { brandName: 'Keep me' });
      // What a preview build left: step 10 was the prescriptions step, so no sync tables exist.
      for (const t of ['sync_state', 'sync_local', 'sync_conflicts']) {
        await sql.raw(`DROP TABLE ${t}`).execute(h.db);
      }
      await setVersion(h, 10);
      const r = await runLedgerMigrations(h.db, {
        rebuild: async (d) => void (await rebuildProjections(d)),
      });
      expect(r.from).toBe(10);
      expect(r.to).toBe(LATEST_SCHEMA_VERSION);
      for (const t of ['sync_state', 'sync_local', 'sync_conflicts', 'prescriptions']) {
        expect(await hasTable(h, t)).toBe(true);
      }
      expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION);
      const kept = await sql<{ n: number }>`SELECT COUNT(*) AS n FROM products`.execute(h.db);
      expect(kept.rows[0]?.n).toBe(1);
      // And a second start applies nothing.
      expect((await runLedgerMigrations(h.db)).applied).toEqual([]);
    } finally {
      h.close();
    }
  });
});
