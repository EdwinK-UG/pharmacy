import { rebuildProjections, type CommandBus, type ReplayRunner } from '@dawa/core';
import {
  runLedgerMigrations,
  type createDawaDb,
  type LedgerDatabase,
  type LedgerMigration,
} from '@dawa/db';
import { checkpointIfSyncing } from '../sync/checkpoint-gate.js';

type LedgerDb = ReturnType<typeof createDawaDb<LedgerDatabase>>;

export interface MigrateAndOpenOptions {
  /** The browser's in-worker replay (R1-P2 (d)); null replays from here. */
  replayRunner: ReplayRunner | null;
  /** Opens the command bus on the migrated ledger. */
  openBus: () => Promise<CommandBus>;
  /** Progress of a rebuild after an upgrade, for the "Opening the ledger…" screen. */
  onRebuildProgress?: (done: number, total: number) => void;
  /** Runs once the migrations are done, before the bus opens. */
  onMigrated?: () => void;
  /** Whether this device syncs (default: `syncIsSetUp`). Tests pass their own. */
  syncs?: (bus: Pick<CommandBus, 'readLicence'>) => Promise<boolean>;
  /** Tests only: the migration list. */
  migrations?: readonly LedgerMigration[];
}

/**
 * Runs the ledger migrations (ADR-013), then opens the command bus. A step that changes a
 * projection is followed by a full rebuild from the ops before the version is recorded.
 *
 * After such a rebuild, a device that syncs gets the projection checkpoint at the newest op (R1-P2
 * (e)). It is set only once the bus is open: `runLedgerMigrations` records the new schema version
 * after the rebuild returns, and opening the bus drops a journal stamped with an older version, so a
 * checkpoint taken inside the rebuild was thrown away at once (review #164).
 */
export async function migrateAndOpenBus(
  db: LedgerDb,
  options: MigrateAndOpenOptions,
): Promise<CommandBus> {
  let rebuilt = false;
  await runLedgerMigrations(db, {
    ...(options.migrations ? { migrations: options.migrations } : {}),
    rebuild: async (d) => {
      await rebuildProjections(d, undefined, {
        runner: options.replayRunner,
        ...(options.onRebuildProgress ? { onProgress: options.onRebuildProgress } : {}),
      });
      rebuilt = true;
    },
  });
  options.onMigrated?.();
  const bus = await options.openBus();
  if (rebuilt) await checkpointIfSyncing(db, bus, options.syncs);
  return bus;
}
