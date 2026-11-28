import { CommandBus, rebuildProjections, seedBaseCatalogue } from '@dawa/core';
import {
  createDawaDb,
  runLedgerMigrations,
  SqliteWasmWorkerExecutor,
  TauriSqliteExecutor,
  type LedgerDatabase,
  type SqliteExecutor,
  type TauriInvokeFn,
} from '@dawa/db';
import { EULA_VERSION } from '@dawa/licensing';
import { getDevicePublicKey } from '../licence/device.js';
import { isTauriRuntime } from '../pwa.js';

export type DawaLedgerDb = ReturnType<typeof createDawaDb<LedgerDatabase>>;

export interface AppLedgerHandle {
  db: DawaLedgerDb;
  bus: CommandBus;
  deviceId: string;
  /**
   * A fresh command bus on the same database. A restore replaces every row, so the old bus's
   * clock and caches are stale; the restore opens a new one to append its own record.
   */
  reopenBus: () => Promise<CommandBus>;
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

async function trustedLicenceKeys(invoke: TauriInvokeFn | null): Promise<readonly string[]> {
  if (invoke) {
    try {
      const fromRust = await invoke<string[]>('licence_trusted_keys');
      if (Array.isArray(fromRust) && fromRust.length > 0) return fromRust;
    } catch {
      // An older shell without the command: fall back to the build's own keys.
    }
  }
  return __DAWA_LICENCE_PUBKEYS__;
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
      // Versioned, ordered, transactional migrations (ADR-013). A step that changes a projection
      // is followed by a full rebuild from the ops before the version is recorded.
      await runLedgerMigrations(db, { rebuild: async (d) => void (await rebuildProjections(d)) });
      const deviceId = getOrCreateDeviceId();
      // Licence enforcement lives in the core bus. Trust roots: in the desktop shell the keys
      // compiled into the Rust binary (a modified web bundle cannot add its own); otherwise the
      // public keys this build was made with. A build with no keys trusts no licence.
      const trusted = await trustedLicenceKeys(tauriInvoke);
      const openBus = () =>
        CommandBus.open(db, deviceId, {
          trustedPublicKeys: trusted,
          devicePublicKey: getDevicePublicKey(),
          requiredEulaVersion: EULA_VERSION,
        });
      const bus = await openBus();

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

      const handle: AppLedgerHandle = {
        db,
        bus,
        deviceId,
        reopenBus: async () => {
          handle.bus = await openBus();
          return handle.bus;
        },
      };
      return handle;
    })().catch((err: unknown) => {
      ledgerPromise = null;
      throw err;
    });
  }
  return ledgerPromise;
}
