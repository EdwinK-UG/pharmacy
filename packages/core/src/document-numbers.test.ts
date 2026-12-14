/**
 * R1-P1 / R3-P3: receipt and document numbers come from an index seek, not a read of every sale.
 * The next number is one more than the largest whole-number ending in this till's series, as
 * before, and it stays right past 999,999, across tills and after migration 12 on an old ledger.
 * Made-up data only.
 */
import {
  createDawaDb,
  LATEST_SCHEMA_VERSION,
  readSchemaVersion,
  runLedgerMigrations,
  type LedgerDatabase,
  type SqliteExecutor,
  type SqlitePragmaStatus,
  type SqliteQueryResult,
} from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { sql, type Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandBus, type CommandContext } from './command-bus.js';
import { documentPrefix, nextDocumentNumber } from './pos-rules.js';
import { TEST_ASOF, TEST_NOW } from './test-harness.js';

type DocType = 'RCP' | 'INV' | 'DN' | 'CN' | 'GRN';

interface Call {
  sql: string;
  parameters: readonly unknown[];
  rows: number;
}

/** Passes every statement through, and notes the ones run while `recording` is on. */
class RecordingExecutor implements SqliteExecutor {
  readonly dialectKind: SqliteExecutor['dialectKind'];
  calls: Call[] = [];
  recording = false;

  constructor(readonly inner: SqliteExecutor) {
    this.dialectKind = inner.dialectKind;
  }

  async execute<R = Record<string, unknown>>(
    query: string,
    parameters: readonly unknown[] = [],
  ): Promise<SqliteQueryResult<R>> {
    const r = await this.inner.execute<R>(query, parameters);
    if (this.recording) this.calls.push({ sql: query, parameters, rows: r.rows.length });
    return r;
  }
  beginTransaction(): Promise<void> {
    return this.inner.beginTransaction();
  }
  commitTransaction(): Promise<void> {
    return this.inner.commitTransaction();
  }
  rollbackTransaction(): Promise<void> {
    return this.inner.rollbackTransaction();
  }
  getPragmaStatus(): Promise<SqlitePragmaStatus> {
    return this.inner.getPragmaStatus();
  }
  close(): Promise<void> {
    return this.inner.close();
  }
}

const TILL_A = 'dev-till-a1b2';
const TILL_B = 'dev-till-c3d4';

interface Ledger {
  db: Kysely<LedgerDatabase>;
  rec: RecordingExecutor;
}

const open: Ledger[] = [];
afterEach(async () => {
  for (const l of open.splice(0)) await l.db.destroy();
});

/** A ledger where two tills have each written an op, so both are known devices. */
async function ledger(tills: readonly string[] = [TILL_A, TILL_B]): Promise<Ledger> {
  const rec = new RecordingExecutor(new NodeSqliteExecutor(':memory:'));
  const db = createDawaDb<LedgerDatabase>(rec);
  open.push({ db, rec });
  await runLedgerMigrations(db);
  let n = 0;
  for (const deviceId of tills) {
    const bus = await CommandBus.open(db, deviceId, 'unenforced');
    const ctx: CommandContext = {
      tenantId: 'ten-pilot',
      branchId: 'br-main',
      deviceId,
      actorUserId: 'usr-clerk',
      asOfDateIso: TEST_ASOF,
      nowMs: TEST_NOW + (n += 1) * 10,
    };
    await bus.dispatch(
      {
        type: 'product.upserted',
        payload: {
          productId: `prod-${deviceId}`,
          fields: { brandName: 'Test Paracetamol 500', regClass: 'OTC' },
        },
      },
      ctx,
    );
  }
  return { db, rec };
}

/** Sale rows numbered `<series><from..to>` (six digits or more), straight into the projection. */
async function seedSales(
  db: Kysely<LedgerDatabase>,
  deviceId: string,
  series: string,
  from: number,
  to: number,
): Promise<void> {
  await sql`
    INSERT INTO sales (id, number, branch_id, device_id, cashier_id, channel, status, subtotal,
                       discount, tax, total, rounding, created_at)
    WITH RECURSIVE s(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM s WHERE i < ${to})
    SELECT 'sale-' || ${series} || i, ${series} || printf('%06d', i), 'br-main', ${deviceId},
           'usr-clerk', 'retail', 'completed', 1000, 0, 0, 1000, 0, '2026-11-28T09:00:00.000Z'
    FROM s
  `.execute(db);
}

async function seedDocuments(
  db: Kysely<LedgerDatabase>,
  deviceId: string,
  kind: 'invoice' | 'credit_note',
  series: string,
  deliverySeries: string | null,
  from: number,
  to: number,
): Promise<void> {
  await sql`
    INSERT INTO sales_documents (id, kind, number, delivery_note_no, device_id, customer_name,
                                 total_ugx, created_at)
    WITH RECURSIVE s(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM s WHERE i < ${to})
    SELECT 'doc-' || ${series} || i, ${kind}, ${series} || printf('%06d', i),
           CASE WHEN ${deliverySeries} IS NULL THEN NULL ELSE ${deliverySeries} || printf('%06d', i) END,
           ${deviceId}, 'Test Clinic', 5000, '2026-11-28T09:00:00.000Z'
    FROM s
  `.execute(db);
}

async function seedGrns(
  db: Kysely<LedgerDatabase>,
  series: string,
  from: number,
  to: number,
): Promise<void> {
  await sql`
    INSERT INTO grns (id, grn_no, supplier_id, invoice_no, invoice_date, subtotal_ugx, total_ugx,
                      verified_by, posted_at, created_at)
    WITH RECURSIVE s(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM s WHERE i < ${to})
    SELECT 'grn-' || ${series} || i, ${series} || printf('%06d', i), 'sup-test', 'SUP-' || i,
           '2026-11-28', 1000, 1000, 'usr-clerk', '2026-11-28T09:00:00.000Z',
           '2026-11-28T09:00:00.000Z'
    FROM s
  `.execute(db);
}

/** Runs `fn` and returns what it sent to SQLite. */
async function recorded<T>(l: Ledger, fn: () => Promise<T>): Promise<{ value: T; calls: Call[] }> {
  l.rec.calls = [];
  l.rec.recording = true;
  try {
    const value = await fn();
    return { value, calls: l.rec.calls };
  } finally {
    l.rec.recording = false;
  }
}

async function planOf(l: Ledger, call: Call): Promise<string> {
  const r = await l.rec.inner.execute<{ detail: string }>(
    `EXPLAIN QUERY PLAN ${call.sql}`,
    call.parameters,
  );
  return r.rows.map((x) => x.detail).join(' | ');
}

const indexNames = async (db: Kysely<LedgerDatabase>): Promise<string[]> =>
  (
    await sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%number_series' ORDER BY name
    `.execute(db)
  ).rows.map((r) => r.name);

const NUMBER_INDEXES = [
  'idx_grns_number_series',
  // Step 17: receipts and invoices count every device's sales in the series.
  'idx_sales_any_device_number_series',
  'idx_sales_documents_dn_number_series',
  'idx_sales_documents_number_series',
  'idx_sales_number_series',
];

describe('document numbers from an index (R1-P1, R3-P3)', () => {
  it('finds the next number with two statements, a few rows back and no scan of the documents', async () => {
    const l = await ledger();
    // Till A: 3,000 receipts and 200 invoices. Till B: 500 receipts of its own.
    await seedSales(l.db, TILL_A, 'RCP-A1B2-', 1, 3000);
    await seedSales(l.db, TILL_A, 'INV-A1B2-', 1, 200);
    await seedSales(l.db, TILL_B, 'RCP-C3D4-', 1, 500);
    await seedDocuments(l.db, TILL_A, 'invoice', 'INV-A1B2-', 'DN-A1B2-', 1, 200);
    await seedDocuments(l.db, TILL_A, 'credit_note', 'CN-A1B2-', null, 1, 40);
    await seedGrns(l.db, 'GRN-A1B2-', 1, 300);

    const expected: Record<DocType, string> = {
      RCP: 'RCP-A1B2-003001',
      INV: 'INV-A1B2-000201',
      DN: 'DN-A1B2-000201',
      CN: 'CN-A1B2-000041',
      GRN: 'GRN-A1B2-000301',
    };
    for (const docType of Object.keys(expected) as DocType[]) {
      const { value, calls } = await recorded(l, () => nextDocumentNumber(l.db, docType, TILL_A));
      expect(value).toBe(expected[docType]);
      // Over the Tauri bridge every statement is a round trip and every row is copied across it.
      expect(calls.length, `${docType}: statements`).toBeLessThanOrEqual(2);
      const rows = calls.reduce((sum, c) => sum + c.rows, 0);
      expect(rows, `${docType}: rows returned`).toBeLessThanOrEqual(4);
      for (const call of calls) {
        const plan = await planOf(l, call);
        expect(plan, `${docType}: ${call.sql}`).not.toMatch(
          /\bSCAN (sales|sales_documents|grns|ops)\b/,
        );
      }
      const plans = (await Promise.all(calls.map((c) => planOf(l, c)))).join(' | ');
      const table = {
        RCP: 'sales',
        INV: 'sales',
        DN: 'sales_documents',
        CN: 'sales_documents',
        GRN: 'grns',
      }[docType];
      expect(plans).toMatch(
        new RegExp(`SEARCH ${table} USING (COVERING )?INDEX \\w+_number_series`),
      );
    }
  });

  it('keeps counting past 999,999, and each series counts only its own whole-number endings', async () => {
    const l = await ledger();
    await seedSales(l.db, TILL_A, 'RCP-A1B2-', 999_990, 1_000_004);
    await seedSales(l.db, TILL_A, 'INV-A1B2-', 1, 7);
    // Till B's receipts with a longer number do not move till A's series.
    await seedSales(l.db, TILL_B, 'RCP-C3D4-', 12_345_670, 12_345_678);
    expect(await nextDocumentNumber(l.db, 'RCP', TILL_A)).toBe('RCP-A1B2-1000005');
    expect(await nextDocumentNumber(l.db, 'INV', TILL_A)).toBe('INV-A1B2-000008');
    expect(await nextDocumentNumber(l.db, 'RCP', TILL_B)).toBe('RCP-C3D4-12345679');

    // An ending that is not all digits is not part of the series (the app never writes one).
    await sql`
      INSERT INTO sales (id, number, branch_id, device_id, cashier_id, channel, status, subtotal,
                         discount, tax, total, rounding, created_at)
      VALUES ('sale-odd', 'RCP-A1B2-99999999X', 'br-main', ${TILL_A}, 'usr-clerk', 'retail',
              'completed', 1000, 0, 0, 1000, 0, '2026-11-28T09:00:00.000Z')
    `.execute(l.db);
    expect(await nextDocumentNumber(l.db, 'RCP', TILL_A)).toBe('RCP-A1B2-1000005');

    // The six-digit form still sorts below the seven-digit one when both exist.
    await seedSales(l.db, TILL_A, 'RCP-A1B2-', 1, 5);
    expect(await nextDocumentNumber(l.db, 'RCP', TILL_A)).toBe('RCP-A1B2-1000005');
  });

  it('a new till starts at 000001, and goods-received numbers still count every till in the series', async () => {
    const l = await ledger();
    expect(await nextDocumentNumber(l.db, 'RCP', TILL_A)).toBe('RCP-A1B2-000001');
    expect(await nextDocumentNumber(l.db, 'GRN', TILL_A)).toBe('GRN-A1B2-000001');
    // GRN rows carry no till, so every GRN in the series counts (as before this change).
    await seedGrns(l.db, 'GRN-A1B2-', 1, 12);
    expect(await nextDocumentNumber(l.db, 'GRN', TILL_A)).toBe('GRN-A1B2-000013');
    // A credit note number counts only credit notes, not an invoice that happens to share it.
    await seedDocuments(l.db, TILL_A, 'invoice', 'CN-A1B2-', null, 1, 9);
    expect(await nextDocumentNumber(l.db, 'CN', TILL_A)).toBe('CN-A1B2-000001');
  });

  it('works out the till part of the number in one statement however many tills there are', async () => {
    const l = await ledger([TILL_A, TILL_B, 'dev-till-e5f6', 'dev-till-g7h8']);
    const { value, calls } = await recorded(l, () => documentPrefix(l.db, TILL_A));
    expect(value).toBe('A1B2');
    expect(calls).toHaveLength(1);
    expect(await planOf(l, calls[0] as Call)).not.toMatch(/\bSCAN ops\b/);

    // A till whose id ends the same way switches this till to the longer part (ADR-025).
    const clash = await ledger([TILL_A, 'dev-other-a1b2']);
    expect(await documentPrefix(clash.db, TILL_A)).toBe('TILLA1B2');
    expect(await documentPrefix(clash.db, 'dev-other-a1b2')).toBe('THERA1B2');
    // An empty ledger (nothing written yet) has no other till.
    const empty = await ledger([]);
    expect(await documentPrefix(empty.db, TILL_A)).toBe('A1B2');
  });

  it('migration 12 adds the number indexes to an existing ledger, with no rebuild, and keeps the numbers', async () => {
    const l = await ledger();
    await seedSales(l.db, TILL_A, 'RCP-A1B2-', 1, 250);
    await seedGrns(l.db, 'GRN-A1B2-', 1, 3);
    const before = await nextDocumentNumber(l.db, 'RCP', TILL_A);
    // A ledger written by the previous version: version 11 and none of the new indexes.
    for (const name of await indexNames(l.db)) await sql.raw(`DROP INDEX ${name}`).execute(l.db);
    await sql`PRAGMA user_version = 11`.execute(l.db);

    // No `rebuild` is passed: the step only adds indexes, so it must not ask for a replay.
    const r = await runLedgerMigrations(l.db);
    expect(r.from).toBe(11);
    // Steps 13 (R1-P7) and 14 (R1-P4) come after it and only drop or add an ops index; steps 15
    // and 16 add device-only tables; step 17 adds the one-sale-per-number index.
    expect(r.applied).toEqual([
      expect.stringMatching(/^12: /),
      expect.stringMatching(/^13: /),
      expect.stringMatching(/^14: /),
      expect.stringMatching(/^15: /),
      expect.stringMatching(/^16: /),
      expect.stringMatching(/^17: /),
    ]);
    expect(await readSchemaVersion(l.db)).toBe(LATEST_SCHEMA_VERSION);
    expect(await indexNames(l.db)).toEqual(NUMBER_INDEXES);
    expect(await nextDocumentNumber(l.db, 'RCP', TILL_A)).toBe(before);
    expect(before).toBe('RCP-A1B2-000251');
    expect(await nextDocumentNumber(l.db, 'GRN', TILL_A)).toBe('GRN-A1B2-000004');
    // Repeating the step (a power cut before the version was written) is harmless.
    await sql`PRAGMA user_version = 11`.execute(l.db);
    expect((await runLedgerMigrations(l.db)).applied).toHaveLength(6);
    expect(await indexNames(l.db)).toEqual(NUMBER_INDEXES);
  });
});
