import {
  buildCredentialPayload,
  buildUserCreatedPayload,
  CommandBus,
  generateDemoCatalogueAndSales,
  type CommandContext,
} from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import type { Kysely } from 'kysely';

/** Cheap scrypt so tests are fast; the stored hash records its own cost. */
export const CHEAP = { N: 1024, r: 8, p: 1 };
/** Cheap Argon2 for tests only (the app default is 64 MiB x 3). */
export const CHEAP_KDF = { m: 64, t: 1, p: 1 };

export interface Ledger {
  db: Kysely<LedgerDatabase>;
  bus: CommandBus;
  deviceId: string;
  ctx: (extra?: Partial<CommandContext>) => CommandContext;
  close: () => Promise<void>;
}

export async function newLedger(deviceId: string): Promise<Ledger> {
  const executor = new NodeSqliteExecutor(':memory:');
  const db = createDawaDb<LedgerDatabase>(executor);
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, deviceId, 'unenforced');
  let n = 0;
  return {
    db,
    bus,
    deviceId,
    ctx: (extra = {}) => ({
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId,
      actorUserId: 'usr-owner',
      nowMs: Date.now() + (n += 1),
      ...extra,
    }),
    close: () => db.destroy(),
  };
}

/** An owner and a cashier with REAL (cheap) credential hashes, plus some demo sales. */
export async function populate(l: Ledger, opts: { products?: number } = {}): Promise<void> {
  const owner = await buildUserCreatedPayload(
    {
      userId: 'usr-owner',
      displayName: 'Olivia Owner',
      role: 'owner',
      initials: 'OO',
      pin: '1234',
      password: 'owner-pass-1',
      createdAt: new Date().toISOString(),
    },
    { pin: CHEAP, password: CHEAP },
  );
  await l.bus.dispatch({ type: 'user.created', payload: owner }, l.ctx());
  const cashier = await buildUserCreatedPayload(
    {
      userId: 'usr-cara',
      displayName: 'Cara Cashier',
      role: 'cashier',
      pin: '4321',
      createdAt: new Date().toISOString(),
    },
    { pin: CHEAP, password: CHEAP },
  );
  await l.bus.dispatch({ type: 'user.created', payload: cashier }, l.ctx());
  await l.bus.dispatch(
    {
      type: 'user.credential_set',
      payload: await buildCredentialPayload('usr-cara', 'pin', '9876', new Date().toISOString(), {
        pin: CHEAP,
        password: CHEAP,
      }),
    },
    l.ctx({ actorUserId: 'usr-cara' }),
  );
  await l.bus.dispatch(
    { type: 'setting.changed', payload: { key: 'security.autoLockMinutes', value: 7 } },
    l.ctx(),
  );
  await generateDemoCatalogueAndSales(l.db, {
    productCount: opts.products ?? 40,
    daysOfSales: 15,
    salesPerDay: 3,
    deviceId: `${l.deviceId}-demo`,
    tenantId: 'ten-local',
    branchId: 'br-main',
    actorUserId: 'usr-owner',
  });
}
