/**
 * Review #164: after a restore, the projection checkpoint is set only on a device that syncs (its
 * journal costs every sale a few writes), and only after the backup keys and the Drive state are
 * saved, so a failure there can never lose them. Made-up data only.
 */
import { checkpointPosition, CommandBus, type CommandContext } from '@dawa/core';
import type { RestoreResult } from '@dawa/backup';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { afterRestore, type AfterRestoreDeps } from './after-restore.js';

let executor: NodeSqliteExecutor;
let db: ReturnType<typeof createDawaDb<LedgerDatabase>>;
let bus: CommandBus;
const result = {
  restoreId: 'rst-1',
  meta: { chainHeads: [{ deviceId: 'dev-rst', seq: 1 }] },
  keyset: { kid: 'keyset-made-up' },
} as unknown as RestoreResult;

beforeEach(async () => {
  executor = new NodeSqliteExecutor(':memory:');
  db = createDawaDb<LedgerDatabase>(executor);
  await runLedgerMigrations(db);
  bus = await CommandBus.open(db, 'dev-rst', 'unenforced');
  const ctx: CommandContext = {
    tenantId: 'ten-rst',
    branchId: 'br-main',
    deviceId: 'dev-rst',
    actorUserId: 'usr-rst',
    nowMs: Date.parse('2026-12-01T08:00:00.000Z'),
  };
  await bus.dispatch(
    {
      type: 'product.upserted',
      payload: { productId: 'p1', fields: { brandName: 'Restore Tabs', regClass: 'OTC' } },
    },
    ctx,
  );
});
afterEach(() => db.destroy());

function deps(syncs: boolean | Error): AfterRestoreDeps {
  return {
    db,
    bus,
    deviceId: 'dev-rst',
    saveKeyset: vi.fn(),
    saveDriveState: vi.fn(),
    publishBackupStatus: vi.fn(),
    syncs: () => (syncs instanceof Error ? Promise.reject(syncs) : Promise.resolve(syncs)),
  };
}

async function journalExists(): Promise<boolean> {
  const t = await executor.execute<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'ckpt_ctl'",
  );
  return Number(t.rows[0]?.n) === 1;
}

describe('after a restore (review #164)', () => {
  it('a device that does not sync gets no checkpoint journal', async () => {
    const d = deps(false);
    await afterRestore(result, d);
    expect(await checkpointPosition(db)).toBeNull();
    expect(await journalExists()).toBe(false);
    expect(d.saveKeyset).toHaveBeenCalledWith(result.keyset);
    expect(d.saveDriveState).toHaveBeenCalledOnce();
  });

  it('a device that syncs gets the checkpoint at the newest op', async () => {
    await afterRestore(result, deps(true));
    expect(await checkpointPosition(db)).not.toBeNull();
  });

  it('the keys and the Drive state are saved even when the checkpoint fails', async () => {
    // The checkpoint's transaction fails (a full disk, a closed database).
    const failing = new Proxy(db, {
      get: (target, prop, receiver) =>
        prop === 'transaction'
          ? () => ({ execute: () => Promise.reject(new Error('disk full')) })
          : Reflect.get(target, prop, receiver),
    });
    const d = { ...deps(true), db: failing };
    await expect(afterRestore(result, d)).resolves.toBe(result);
    expect(d.saveKeyset).toHaveBeenCalledWith(result.keyset);
    expect(d.saveDriveState).toHaveBeenCalledOnce();
    expect(d.publishBackupStatus).toHaveBeenCalledOnce();
    const d2 = deps(new Error('licence read failed'));
    await expect(afterRestore(result, d2)).resolves.toBe(result);
    expect(d2.saveKeyset).toHaveBeenCalledOnce();
  });
});
