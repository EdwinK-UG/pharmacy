/**
 * R1-P7: the ops table carried two identical indexes on (device_id, seq): the one SQLite builds
 * for UNIQUE(device_id, seq), and idx_ops_device_seq. Migration 13 drops the second. Every op
 * written now updates one index on those columns instead of two, and the queries that look up a
 * till's ops by number still seek an index. Made-up data only.
 */
import {
  createDawaDb,
  LATEST_SCHEMA_VERSION,
  readSchemaVersion,
  runLedgerMigrations,
  type LedgerDatabase,
} from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { sql, type Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';

const open: Kysely<LedgerDatabase>[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.destroy();
});

async function ledger(): Promise<Kysely<LedgerDatabase>> {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  open.push(db);
  await runLedgerMigrations(db);
  return db;
}

/** Each index on `ops` with its columns in order, e.g. `sqlite_autoindex_ops_2: device_id,seq`. */
async function opsIndexes(db: Kysely<LedgerDatabase>): Promise<string[]> {
  const list = await sql<{ name: string }>`SELECT name FROM pragma_index_list('ops')`.execute(db);
  const out: string[] = [];
  for (const { name } of list.rows) {
    const cols = await sql<{
      name: string;
    }>`SELECT name FROM pragma_index_info(${name}) ORDER BY seqno`.execute(db);
    out.push(`${name}: ${cols.rows.map((c) => c.name).join(',')}`);
  }
  return out.sort();
}

async function plan(db: Kysely<LedgerDatabase>, query: string): Promise<string> {
  const r = await sql<{ detail: string }>`EXPLAIN QUERY PLAN ${sql.raw(query)}`.execute(db);
  return r.rows.map((row) => row.detail).join(' | ');
}

async function addOps(db: Kysely<LedgerDatabase>, deviceId: string, count: number): Promise<void> {
  for (let seq = 1; seq <= count; seq++) {
    await sql`INSERT INTO ops (id, tenant_id, branch_id, device_id, seq, hlc, actor_user_id, type,
        payload, schema_version, prev_hash, hash)
      VALUES (${`${deviceId}-${String(seq)}`}, 'tenant-1', 'branch-1', ${deviceId}, ${seq},
        ${`hlc-${String(seq)}`}, 'user-1', 'test', '{}', 1, ${`h${String(seq - 1)}`},
        ${`h${String(seq)}`})`.execute(db);
  }
}

const onDeviceAndSeq = (rows: string[]) => rows.filter((r) => r.endsWith(': device_id,seq'));

describe('ledger storage: one index on ops (device_id, seq) (R1-P7)', () => {
  it('a new ledger has only the UNIQUE index on (device_id, seq)', async () => {
    const db = await ledger();
    const both = onDeviceAndSeq(await opsIndexes(db));
    expect(both).toHaveLength(1);
    expect(both[0]).toMatch(/^sqlite_autoindex_ops_\d+: device_id,seq$/);
  });

  it('migration 13 drops the copy on an existing ledger and keeps every op', async () => {
    const db = await ledger();
    // A ledger written by the previous version: version 12, with the copy present.
    await sql`CREATE INDEX idx_ops_device_seq ON ops (device_id, seq)`.execute(db);
    await sql`PRAGMA user_version = 12`.execute(db);
    await addOps(db, 'till-a', 30);
    await addOps(db, 'till-b', 30);
    expect(onDeviceAndSeq(await opsIndexes(db))).toHaveLength(2);

    // No `rebuild` is passed: the step only drops an index, so it must not ask for a replay.
    const r = await runLedgerMigrations(db);
    expect(r.from).toBe(12);
    // Step 14 (R1-P4) comes after it and only adds the shelf-count index; steps 15 and 16
    // device-only tables; step 17 the one-sale-per-number index.
    expect(r.applied).toEqual([
      expect.stringMatching(/^13: /),
      expect.stringMatching(/^14: /),
      expect.stringMatching(/^15: /),
      expect.stringMatching(/^16: /),
      expect.stringMatching(/^17: /),
      expect.stringMatching(/^18: /),
    ]);
    expect(await readSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    expect(await opsIndexes(db)).not.toContain('idx_ops_device_seq: device_id,seq');
    expect(onDeviceAndSeq(await opsIndexes(db))).toHaveLength(1);
    const count = await sql<{ n: number }>`SELECT COUNT(*) AS n FROM ops`.execute(db);
    expect(count.rows[0]?.n).toBe(60);
    const integrity = await sql<{ integrity_check: string }>`PRAGMA integrity_check`.execute(db);
    expect(integrity.rows).toEqual([{ integrity_check: 'ok' }]);

    // Repeating the step (a power cut before the version was written) is harmless.
    await sql`PRAGMA user_version = 12`.execute(db);
    expect((await runLedgerMigrations(db)).applied).toHaveLength(6);
    expect(onDeviceAndSeq(await opsIndexes(db))).toHaveLength(1);
  });

  it("a till's newest op and one op by number are still index seeks, not scans", async () => {
    const db = await ledger();
    await addOps(db, 'till-a', 30);
    const newest = await plan(
      db,
      "SELECT hash FROM ops WHERE device_id = 'till-a' ORDER BY seq DESC LIMIT 1",
    );
    expect(newest).toMatch(/SEARCH ops USING INDEX sqlite_autoindex_ops_\d+ \(device_id=\?\)/);
    expect(newest).not.toMatch(/TEMP B-TREE/);
    const one = await plan(db, "SELECT id FROM ops WHERE device_id = 'till-a' AND seq = 7");
    expect(one).toMatch(
      /SEARCH ops USING INDEX sqlite_autoindex_ops_\d+ \(device_id=\? AND seq=\?\)/,
    );
  });
});
