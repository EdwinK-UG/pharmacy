import { CommandBus, seedBaseCatalogue } from '@dawa/core';
import {
  createDawaDb,
  runLedgerMigrations,
  SqliteWasmWorkerExecutor,
  TauriSqliteExecutor,
  type LedgerDatabase,
  type SqliteExecutor,
  type TauriInvokeFn,
} from '@dawa/db';
import { isTauriRuntime } from '../pwa.js';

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

export function getTauriInvoke(): TauriInvokeFn | null {
  const win = window as unknown as {
    __TAURI_INTERNALS__?: { invoke?: TauriInvokeFn };
  };
  return typeof win.__TAURI_INTERNALS__?.invoke === 'function'
    ? win.__TAURI_INTERNALS__.invoke
    : null;
}

let ledgerPromise: Promise<AppLedgerHandle> | null = null;

/**
 * Returns the app-wide singleton SQLite + CommandBus handle.
 * Uses native Tauri SQLite (WAL + synchronous=FULL) inside the desktop shell (ADR-002),
 * and SQLite-WASM over OPFS SAH-pool in the browser PWA.
 */
export function getAppLedger(): Promise<AppLedgerHandle> {
  if (!ledgerPromise) {
    ledgerPromise = (async () => {
      let executor: SqliteExecutor;
      const tauriInvoke = isTauriRuntime() ? getTauriInvoke() : null;

      if (tauriInvoke) {
        const nativeExec = new TauriSqliteExecutor(tauriInvoke);
        await nativeExec.open('dawa-ledger.sqlite3');
        executor = nativeExec;
      } else {
        const worker = new Worker(new URL('../spikes/sqlite.worker.ts', import.meta.url), {
          type: 'module',
        });
        const wasmExec = new SqliteWasmWorkerExecutor(worker);
        await wasmExec.open('/dawa-ledger.sqlite3');
        executor = wasmExec;
      }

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
