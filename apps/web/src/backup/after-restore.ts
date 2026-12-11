import type { CommandBus } from '@dawa/core';
import { driveStateAfterRestore, type RestoreResult } from '@dawa/backup';
import type { DawaLedgerDb } from '../db/client.js';
import { checkpointIfSyncing } from '../sync/checkpoint-gate.js';
import type { saveDriveState, saveKeyset } from './keystore.js';
import type { publishBackupStatus } from './status.js';

export interface AfterRestoreDeps {
  db: DawaLedgerDb;
  bus: Pick<CommandBus, 'readLicence'>;
  deviceId: string;
  saveKeyset: typeof saveKeyset;
  saveDriveState: typeof saveDriveState;
  publishBackupStatus: typeof publishBackupStatus;
  /** Whether this device syncs (default: `syncIsSetUp`). Tests pass their own. */
  syncs?: (bus: Pick<CommandBus, 'readLicence'>) => Promise<boolean>;
}

/** What the app does once a restore has replaced the ledger. */
export async function afterRestore(
  result: RestoreResult,
  deps: AfterRestoreDeps,
): Promise<RestoreResult> {
  // This PC carries on backing up under the same passphrase and recovery key.
  deps.saveKeyset(result.keyset);
  // What Drive holds is the pre-restore timeline: start a new one (cursor at the restored head,
  // a fresh snapshot due), so the next ops are uploaded and a Drive restore is never stale.
  deps.saveDriveState(driveStateAfterRestore(result.meta, deps.deviceId));
  deps.publishBackupStatus({ changed: Date.now(), driveLastOkMs: null, drivePending: null });
  // The restored ledger starts a new life: on a device that syncs, the projection checkpoint goes
  // here (its journal starts empty, so nothing of the replaced ledger is in it), so a late op from
  // another device replays from here, not from op 1 (R1-P2 (e)). Last and best effort, after the
  // keys are saved; and never on a device that does not sync (review #164).
  await checkpointIfSyncing(deps.db, deps.bus, deps.syncs);
  return result;
}
