import { CommandBus, seedBaseCatalogue } from '@dawa/core';
import {
  createDawaDb,
  runLedgerMigrations,
  SqliteWasmWorkerExecutor,
  type LedgerDatabase,
} from '@dawa/db';

export type DawaLedgerDb = ReturnType<typeof createDawaDb<LedgerDatabase>>;

export interface AppLedgerHandle {
  db: DawaLedgerDb;
  bus: CommandBus;
  deviceId: string;
}

const DEVICE_ID_STORAGE_KEY = 'dawa.deviceId';

function getOrCreateDeviceId(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing) return existing;
    const generated = `dev-web-${Math.random().toString(36).slice(2, 10)}`;
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return 'dev-web-local';
  }
}

let ledgerPromise: Promise<AppLedgerHandle> | null = null;

/**
 * Returns the app-wide singleton SQLite + CommandBus handle backed by OPFS SAH-pool.
 * Runs migrations and idempotently seeds base WHO INN generics and default locations on first boot.
 */
export function getAppLedger(): Promise<AppLedgerHandle> {
  if (!ledgerPromise) {
    ledgerPromise = (async () => {
      const worker = new Worker(new URL('../spikes/sqlite.worker.ts', import.meta.url), {
        type: 'module',
      });
      const executor = new SqliteWasmWorkerExecutor(worker);
      await executor.open('/dawa-ledger.sqlite3');
      const db = createDawaDb<LedgerDatabase>(executor);
      await runLedgerMigrations(db);
      const deviceId = getOrCreateDeviceId();
      const bus = await CommandBus.open(db, deviceId);

      const existingGenerics = await db
        .selectFrom('generics')
        .select('id')
        .limit(1)
        .executeTakeFirst();
      if (!existingGenerics) {
        await seedBaseCatalogue(bus, {
          tenantId: 'ten-local',
          branchId: 'br-main',
          deviceId,
          actorUserId: 'usr-system-seed',
        });
      }

      return { db, bus, deviceId };
    })().catch((err: unknown) => {
      ledgerPromise = null;
      throw err;
    });
  }
  return ledgerPromise;
}
