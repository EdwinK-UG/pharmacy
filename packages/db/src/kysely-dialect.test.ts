import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDawaDb } from './kysely-dialect.js';
import { NodeSqliteExecutor } from './node-executor.js';
import { runSpikeMigrations, type SpikeDatabase } from './spike-schema.js';
import { TauriSqliteExecutor } from './tauri-executor.js';

describe('@dawa/db Kysely dialect', () => {
  it('applies WAL + synchronous=FULL on file DB and executes Kysely transactions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dawa-db-test-'));
    const dbPath = join(dir, 'test.sqlite3');
    const executor = new NodeSqliteExecutor(dbPath);
    const db = createDawaDb<SpikeDatabase>(executor);

    try {
      const pragmas = await executor.getPragmaStatus();
      expect(pragmas.journalMode).toBe('wal');
      expect(pragmas.synchronous).toBe(2); // FULL
      expect(pragmas.foreignKeys).toBe(1);

      await runSpikeMigrations(db);

      // Commit transaction
      await db.transaction().execute(async (trx) => {
        await trx
          .insertInto('spike_ops')
          .values({
            id: '01J00000000000000000000001',
            hlc: '1700000000000-0001-dev1',
            type: 'sale.completed',
            payload: '{"totalUgx":5000}',
            hash: 'abc123',
          })
          .execute();
      });

      // Rollback transaction
      await expect(
        db.transaction().execute(async (trx) => {
          await trx
            .insertInto('spike_ops')
            .values({
              id: '01J00000000000000000000002',
              hlc: '1700000000001-0001-dev1',
              type: 'sale.completed',
              payload: '{"totalUgx":9000}',
              hash: 'def456',
            })
            .execute();
          throw new Error('simulated crash before commit');
        }),
      ).rejects.toThrow('simulated crash before commit');

      const rows = await db.selectFrom('spike_ops').selectAll().execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe('01J00000000000000000000001');
    } finally {
      await db.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes TauriSqliteExecutor commands identically through Kysely', async () => {
    const calls: string[] = [];
    const executor = new TauriSqliteExecutor(async <T>(cmd: string) => {
      calls.push(cmd);
      if (cmd === 'db_execute') {
        return { rows: [{ key: 'k1', value: 'v1' }], numAffectedRows: 0, insertId: null } as T;
      }
      if (cmd === 'db_pragma_status') {
        return { vfs: 'rusqlite', journalMode: 'wal', synchronous: 2, foreignKeys: 1 } as T;
      }
      return undefined as T;
    });

    const db = createDawaDb<SpikeDatabase>(executor);
    const rows = await db.selectFrom('spike_kv').selectAll().execute();
    expect(rows).toEqual([{ key: 'k1', value: 'v1' }]);
    expect(calls).toEqual(['db_execute']);
    await db.destroy();
    expect(calls).toEqual(['db_execute', 'db_close']);
  });
});
