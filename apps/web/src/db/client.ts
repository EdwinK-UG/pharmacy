import { pendingJoin, vetPendingJoin } from '../sync/sync-key.js';
import {
  checkMoveInDryRun,
  CommandBus,
  countOwedErasures,
  finishPendingErasures,
  sweepOrphanPrescriptionImages,
  rebuildProjections,
  seedBaseCatalogue,
  type CommandContext,
  type MoveInDecisions,
  type MoveInPlan,
  type MoveInPlanInput,
  type MoveInRunOptions,
  type MoveInRunResult,
  type ReplayRunner,
  type StartOverSnapshot,
} from '@dawa/core';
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
import { perfMark } from '../perf-marks.js';
import { migrateAndOpenBus } from './open-ledger.js';
import { setOpenProgress } from './open-progress.js';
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
  /** The browser's in-worker projection replay (R1-P2 (d)); null on the desktop shell. */
  replayRunner: ReplayRunner | null;
  /** The licence public keys this build trusts (sync re-verifies older licence revisions). */
  trustedKeys: readonly string[];
}

/** Uses the same SQLite schema and command bus as the real seed, with no files or OPFS handles. */
export async function checkStartOverInMemory(
  bus: CommandBus,
  snapshot: StartOverSnapshot,
  audit: Parameters<CommandBus['seedStartOver']>[1],
): Promise<void> {
  const worker = new Worker(new URL('../spikes/sqlite.worker.ts', import.meta.url), {
    type: 'module',
  });
  const executor = new SqliteWasmWorkerExecutor(worker);
  try {
    await executor.open(':memory:');
  } catch (err) {
    worker.terminate();
    throw err;
  }
  const scratch = createDawaDb<LedgerDatabase>(executor);
  try {
    await runLedgerMigrations(scratch, {
      rebuild: async (db) => void (await rebuildProjections(db)),
    });
    await bus.checkStartOverSeed(scratch, snapshot, audit);
  } finally {
    await scratch.destroy();
  }
}

/**
 * Runs a full Move-In dry run against an isolated in-memory SQLite copy of the current ledger.
 * Writes nothing to the real database; surfaces any guard refusal before the real import starts.
 */
export async function checkMoveInInMemory(
  input: MoveInPlanInput,
  decisions: MoveInDecisions,
  ctx: CommandContext,
  options: MoveInRunOptions = {},
): Promise<{ ok: boolean; plan: MoveInPlan; result: MoveInRunResult }> {
  const live = await getAppLedger();
  const worker = new Worker(new URL('../spikes/sqlite.worker.ts', import.meta.url), {
    type: 'module',
  });
  const executor = new SqliteWasmWorkerExecutor(worker);
  try {
    await executor.open(':memory:');
  } catch (err) {
    worker.terminate();
    throw err;
  }
  const scratch = createDawaDb<LedgerDatabase>(executor);
  try {
    await runLedgerMigrations(scratch, {
      rebuild: async (db) => void (await rebuildProjections(db)),
    });
    const existingOps = await live.db.selectFrom('ops').selectAll().orderBy('seq', 'asc').execute();
    const copyChunk = 500;
    for (let i = 0; i < existingOps.length; i += copyChunk) {
      const slice = existingOps.slice(i, i + copyChunk);
      await scratch.insertInto('ops').values(slice).execute();
    }
    await rebuildProjections(scratch);
    const scratchBus = await CommandBus.open(scratch, live.deviceId, {
      trustedPublicKeys: live.trustedKeys,
      devicePublicKey: getDevicePublicKey(),
      requiredEulaVersion: EULA_VERSION,
      allowTestLicence: __DAWA_TEST_MODE__,
    });
    return await checkMoveInDryRun(input, decisions, scratch, scratchBus, ctx, options);
  } finally {
    await scratch.destroy();
  }
}

const DEVICE_ID_STORAGE_KEY = 'dawa.deviceId';

function getOrCreateDeviceId(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing) return existing;
    // 8 base-36 characters from the crypto generator: device ids must not collide between the
    // devices of a pharmacy (their chains and receipt series are kept apart by them).
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    const generated = `dev-web-${Array.from(bytes, (b) => (b % 36).toString(36)).join('')}`;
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

export async function trustedLicenceKeys(invoke: TauriInvokeFn | null): Promise<readonly string[]> {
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

/** True when the browser says another page still holds the database file (OPFS access handle). */
function isHandleBusyError(err: unknown): boolean {
  const text = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /createSyncAccessHandle|Access Handles? cannot be created|NoModificationAllowed/i.test(
    text,
  );
}

/**
 * Opens the browser database. After a reload (or when the app is closed and started again at
 * once) the OLD page's SQLite worker may still hold the file for a moment; on a slow PC that moment
 * is long. That is not an error: try again for up to about 20 s. If the file is still held, another
 * window or tab really has the app open, so say so in plain words (found by the M14 performance
 * run at 20,000 products, where the old page needed several seconds to let go).
 */
async function openBrowserLedger(dbName: string): Promise<SqliteExecutor> {
  const maxAttempts = 40;
  for (let attempt = 1; ; attempt += 1) {
    const worker = new Worker(new URL('../spikes/sqlite.worker.ts', import.meta.url), {
      type: 'module',
    });
    const exec = new SqliteWasmWorkerExecutor(worker);
    try {
      await exec.open(dbName);
      return exec;
    } catch (err) {
      worker.terminate();
      if (!isHandleBusyError(err)) throw err;
      if (attempt >= maxAttempts) {
        throw new Error(
          'The pharmacy data is in use by another window or tab of this app. Close the other window, wait a few seconds and reload this page.',
        );
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

let ledgerPromise: Promise<AppLedgerHandle> | null = null;

/**
 * Returns the app-wide singleton SQLite + CommandBus handle.
 * Uses native Tauri SQLite (WAL + synchronous=FULL) inside the desktop shell (ADR-002),
 * and SQLite-WASM over OPFS SAH-pool in the browser PWA.
 */
/** The one erasure run in flight: start-up and "Retry now" share it, so they never run twice at once. */
let owedRun: Promise<{ failed: string[] }> | null = null;

/**
 * Finishes erasures a restore left owed. Calls made while a run is going share its result. Never
 * throws for a failing erasure (it stays owed and shows as a warning); returns the ids still owed.
 */
export function runOwedErasures(): Promise<{ failed: string[] }> {
  if (!owedRun) {
    owedRun = (async () => {
      const { db, bus, deviceId } = await getAppLedger();
      if ((await countOwedErasures(db)) === 0) return { failed: [] };
      const r = await finishPendingErasures(db, bus, {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        nowMs: Date.now(),
      });
      return { failed: r.failed };
    })().finally(() => {
      owedRun = null;
    });
  }
  return owedRun;
}

export function getAppLedger(startOver?: {
  snapshot: StartOverSnapshot;
  audit: Parameters<CommandBus['seedStartOver']>[1];
}): Promise<AppLedgerHandle> {
  if (!ledgerPromise) {
    ledgerPromise = (async () => {
      // Test builds only: a requested "erase practice data" runs now, before anything opens the file.
      if (__DAWA_TEST_MODE__) {
        const { applyPendingErase } = await import('../test-data/erase.js');
        await applyPendingErase();
      }
      let executor: SqliteExecutor;
      const tauriInvoke = isTauriRuntime() ? getTauriInvoke() : null;

      if (tauriInvoke) {
        const nativeExec = new TauriSqliteExecutor(tauriInvoke);
        await nativeExec.open('dawa-ledger.sqlite3');
        executor = nativeExec;
      } else {
        executor = await openBrowserLedger('/dawa-ledger.sqlite3');
      }

      perfMark('db-opened');
      const db = createDawaDb<LedgerDatabase>(executor);
      // In the browser the projection replay runs inside the SQLite worker, next to the data: one
      // message per replay instead of one per statement (R1-P2 (d)). The desktop shell replays
      // from here for now.
      const replayRunner: ReplayRunner | null =
        executor instanceof SqliteWasmWorkerExecutor
          ? (options) => executor.replayProjections(options)
          : null;
      const deviceId = getOrCreateDeviceId();
      // Licence enforcement lives in the core bus. Trust roots: in the desktop shell the keys
      // compiled into the Rust binary (a modified web bundle cannot add its own); otherwise the
      // public keys this build was made with. A build with no keys trusts no licence.
      const trusted = await trustedLicenceKeys(tauriInvoke);
      const openBus = () =>
        CommandBus.open(
          db,
          deviceId,
          {
            trustedPublicKeys: trusted,
            devicePublicKey: getDevicePublicKey(),
            requiredEulaVersion: EULA_VERSION,
            // ONLY a staging/preview build trusts the built-in TEST licence; production never does
            // (ADR-016).
            allowTestLicence: __DAWA_TEST_MODE__,
          },
          { replayRunner },
        );
      // Versioned, ordered, transactional migrations (ADR-013), then the bus. After a rebuild, a
      // device that syncs gets the projection checkpoint once the bus is open (R1-P2 (e)); the
      // opening screen shows the rebuild's progress.
      const bus = await migrateAndOpenBus(db, {
        replayRunner,
        openBus,
        onRebuildProgress: (done, total) => setOpenProgress({ done, total }),
        onMigrated: () => {
          setOpenProgress(null);
          perfMark('migrated');
        },
      });
      const handle: AppLedgerHandle = {
        db,
        bus,
        deviceId,
        trustedKeys: trusted,
        reopenBus: async () => {
          handle.bus = await openBus();
          return handle.bus;
        },
        replayRunner,
      };
      if (startOver) {
        try {
          await bus.seedStartOver(startOver.snapshot, startOver.audit);
          return handle;
        } catch (err) {
          await db.destroy();
          throw err;
        }
      }

      // A join link is followed only on a fresh device, for its own licence (ADR-025 §6).
      if (pendingJoin()) {
        const own = await db
          .selectFrom('ops')
          .select(['type', 'actor_user_id'])
          .where('device_id', '=', deviceId)
          .execute();
        const readout = await bus.readLicence().catch(() => null);
        vetPendingJoin({
          installedLicenceId: readout?.licence?.licenceId ?? null,
          ownOps: own.map((o) => ({ type: o.type, actor: o.actor_user_id })),
          canErase: !isTauriRuntime(),
        });
      }

      const existingGenerics = await db
        .selectFrom('generics')
        .select('id')
        .limit(1)
        .executeTakeFirst();
      // A device joining an existing pharmacy (ADR-025 §6) gets the catalogue from the other
      // devices: seeding its own copy would add thousands of duplicate ops to the shared ledger.
      if (!existingGenerics && !pendingJoin()) {
        await seedBaseCatalogue(bus, {
          tenantId: 'ten-local',
          branchId: 'br-main',
          deviceId,
          actorUserId: 'usr-system-seed',
        });
      }

      perfMark('ledger-ready');
      // Erasures a restore left owed are retried at every start (best effort, off the start-up path).
      // Off the start-up path, after the ledger is handed out (the run itself asks for it).
      queueMicrotask(() => {
        void runOwedErasures().catch(() => undefined);
        // Photos no prescription refers to (a crash between writing and recording): best effort.
        void sweepOrphanPrescriptionImages(db).catch(() => undefined);
      });
      return handle;
    })().catch((err: unknown) => {
      ledgerPromise = null;
      throw err;
    });
  }
  return ledgerPromise;
}
