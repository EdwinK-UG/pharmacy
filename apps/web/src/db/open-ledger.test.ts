/**
 * T17 / R1-P2 (e), review #164: after an upgrade rebuilds the projections, a device that syncs
 * keeps the projection checkpoint, so the first late op from another device replays from there,
 * not from op 1. A device that does not sync never turns the checkpoint journal on.
 *
 * Made-up products only (the repository is public).
 */
import { checkpointPosition, CommandBus, type CommandContext } from '@dawa/core';
import {
  createDawaDb,
  LEDGER_MIGRATIONS,
  runLedgerMigrations,
  type LedgerDatabase,
  type LedgerMigration,
} from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateAndOpenBus } from './open-ledger.js';

let executor: NodeSqliteExecutor;
let db: ReturnType<typeof createDawaDb<LedgerDatabase>>;
const ctx = (n: number): CommandContext => ({
  tenantId: 'ten-up',
  branchId: 'br-main',
  deviceId: 'dev-up',
  actorUserId: 'usr-up',
  nowMs: Date.parse('2026-12-01T08:00:00.000Z') + n * 1_000,
});
/** Today's steps plus one more that changes a projection, as an upgrade would bring. */
const upgrade: readonly LedgerMigration[] = [
  ...LEDGER_MIGRATIONS,
  {
    id: LEDGER_MIGRATIONS.length + 1,
    name: 'test: a step that needs a projection rebuild',
    up: () => Promise.resolve(),
    rebuildProjections: true,
  },
];
const openBus = () => CommandBus.open(db, 'dev-up', 'unenforced');

beforeEach(async () => {
  executor = new NodeSqliteExecutor(':memory:');
  db = createDawaDb<LedgerDatabase>(executor);
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, 'dev-up', 'unenforced');
  for (const [i, id] of ['p1', 'p2'].entries()) {
    await bus.dispatch(
      {
        type: 'product.upserted',
        payload: { productId: id, fields: { brandName: `Upgrade Tabs ${id}`, regClass: 'OTC' } },
      },
      ctx(i),
    );
  }
});
afterEach(() => db.destroy());

/** The checkpoint journal records projection writes (ckpt_ctl.active = 1). */
async function journalOn(): Promise<boolean> {
  const t = await executor.execute<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'ckpt_ctl'",
  );
  if (Number(t.rows[0]?.n) !== 1) return false;
  const c = await executor.execute<{ active: number }>('SELECT active FROM ckpt_ctl WHERE id = 1');
  return Number(c.rows[0]?.active) === 1;
}

describe('the checkpoint after an upgrade rebuild (review #164)', () => {
  it('a device that syncs still has the checkpoint at the newest op once the bus is open', async () => {
    const newest = await db
      .selectFrom('ops')
      .select(['hlc', 'id'])
      .orderBy('hlc', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    await migrateAndOpenBus(db, {
      replayRunner: null,
      openBus,
      migrations: upgrade,
      syncs: () => Promise.resolve(true),
    });
    expect(await checkpointPosition(db)).toEqual({ hlc: newest.hlc, id: newest.id });
    expect(await journalOn()).toBe(true);
  });

  it('a device that does not sync gets no checkpoint and no journal', async () => {
    await migrateAndOpenBus(db, {
      replayRunner: null,
      openBus,
      migrations: upgrade,
      syncs: () => Promise.resolve(false),
    });
    expect(await checkpointPosition(db)).toBeNull();
    expect(await journalOn()).toBe(false);
  });

  it('no rebuild, no checkpoint: opening an up-to-date ledger changes nothing', async () => {
    await migrateAndOpenBus(db, {
      replayRunner: null,
      openBus,
      syncs: () => Promise.resolve(true),
    });
    expect(await checkpointPosition(db)).toBeNull();
  });

  it('the rebuild reports its progress', async () => {
    const seen: Array<[number, number]> = [];
    await migrateAndOpenBus(db, {
      replayRunner: null,
      openBus,
      migrations: upgrade,
      syncs: () => Promise.resolve(false),
      onRebuildProgress: (done, total) => seen.push([done, total]),
    });
    expect(seen.at(-1)).toEqual([2, 2]);
  });
});
