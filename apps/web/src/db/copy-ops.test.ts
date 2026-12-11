/**
 * The Move-In dry run copies the live ledger's ops into a scratch database (review R3-N3). It must
 * copy every op, a page at a time, even when two devices use the same seq numbers.
 *
 * Made-up ids only (the repository is public).
 */
import {
  createDawaDb,
  runLedgerMigrations,
  type LedgerDatabase,
  type SqliteExecutor,
  type SqlitePragmaStatus,
  type SqliteQueryResult,
} from '@dawa/db';
import sqlite3InitModule, { type Database } from '@sqlite.org/sqlite-wasm';
import { describe, expect, it } from 'vitest';
import { copyOpsInPages } from './copy-ops.js';
import { runStatement } from './worker-sql.js';

class RawExecutor implements SqliteExecutor {
  readonly dialectKind = 'sqlite-wasm-opfs' as const;
  readonly pageSizes: number[] = [];
  constructor(private readonly db: Database) {}
  execute<R = Record<string, unknown>>(
    sql: string,
    parameters: readonly unknown[] = [],
  ): Promise<SqliteQueryResult<R>> {
    const res = runStatement(this.db, sql, parameters);
    if (/^select \* from "ops"/i.test(sql)) this.pageSizes.push(res.rows.length);
    return Promise.resolve({ rows: res.rows as R[], numAffectedRows: BigInt(res.numAffectedRows) });
  }
  beginTransaction(): Promise<void> {
    this.db.exec('BEGIN IMMEDIATE');
    return Promise.resolve();
  }
  commitTransaction(): Promise<void> {
    this.db.exec('COMMIT');
    return Promise.resolve();
  }
  rollbackTransaction(): Promise<void> {
    this.db.exec('ROLLBACK');
    return Promise.resolve();
  }
  getPragmaStatus(): Promise<SqlitePragmaStatus> {
    return Promise.reject(new Error('not used here'));
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

async function ledger() {
  const sqlite3 = await sqlite3InitModule();
  const raw = new sqlite3.oo1.DB(':memory:', 'c');
  const executor = new RawExecutor(raw);
  const db = createDawaDb<LedgerDatabase>(executor);
  await runLedgerMigrations(db);
  return { raw, db, executor };
}

function op(deviceId: string, seq: number) {
  return {
    id: `op-${deviceId}-${seq}`,
    tenant_id: 'ten-copy',
    branch_id: 'br-main',
    device_id: deviceId,
    seq,
    hlc: `2026-12-01T08:00:${String(seq).padStart(2, '0')}.000Z-${deviceId}`,
    actor_user_id: 'usr-copy',
    approver_user_id: null,
    type: 'test.copied',
    payload: '{}',
    schema_version: 1,
    prev_hash: 'x',
    hash: `h-${deviceId}-${seq}`,
  };
}

const allOps = (raw: Database) =>
  runStatement(raw, 'SELECT * FROM ops ORDER BY device_id, seq', []).rows;

describe('copyOpsInPages', () => {
  it('copies every op of every device, never more than a page at a time', async () => {
    const from = await ledger();
    const to = await ledger();
    // Two devices share seq 1-5, and the second page starts inside the first device's ops.
    const ops = [
      ...Array.from({ length: 7 }, (_, i) => op('dev-a', i + 1)),
      ...Array.from({ length: 5 }, (_, i) => op('dev-b', i + 1)),
    ];
    await from.db.insertInto('ops').values(ops).execute();
    from.executor.pageSizes.length = 0;

    expect(await copyOpsInPages(from.db, to.db, 3)).toBe(12);
    expect(allOps(to.raw)).toEqual(allOps(from.raw));
    expect(Math.max(...from.executor.pageSizes)).toBe(3);
  });

  it('copies a ledger whose size is a whole number of pages, and an empty one', async () => {
    const from = await ledger();
    const to = await ledger();
    expect(await copyOpsInPages(from.db, to.db, 3)).toBe(0);
    await from.db
      .insertInto('ops')
      .values(Array.from({ length: 6 }, (_, i) => op('dev-a', i + 1)))
      .execute();
    expect(await copyOpsInPages(from.db, to.db, 3)).toBe(6);
    expect(allOps(to.raw)).toEqual(allOps(from.raw));
  });
});
