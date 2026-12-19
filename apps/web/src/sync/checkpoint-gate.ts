import { takeCheckpoint, type CommandBus } from '@dawa/core';
import type { DawaLedgerDb } from '../db/client.js';
import { licenceIncludesSync } from './relay.js';
import { loadSyncSecret } from './sync-key.js';

/**
 * Sync is set up on this device: its licence includes sync and it holds its sync key for that
 * licence, the condition `SyncProvider` starts sync on. Works before sync has started (at start-up).
 */
export async function syncIsSetUp(bus: Pick<CommandBus, 'readLicence'>): Promise<boolean> {
  const licence = (await bus.readLicence().catch(() => null))?.licence;
  return !!licence && licenceIncludesSync(licence) && loadSyncSecret(licence.licenceId) !== null;
}

/**
 * Sets the sync projection checkpoint (ADR-025 §7) when a rebuild starts a ledger's new life (after
 * an upgrade or a restore), so a late op from another device replays from here, not from op 1
 * (R1-P2 (e)). Only on a device that syncs: once set, the journal records every projection write
 * (a few rows per sale, old row images included), and a device that never replays has no use for
 * it (review #164). Best effort: a failure leaves no checkpoint, so the next late op replays fully.
 */
export async function checkpointIfSyncing(
  db: DawaLedgerDb,
  bus: Pick<CommandBus, 'readLicence'>,
  syncs: (bus: Pick<CommandBus, 'readLicence'>) => Promise<boolean> = syncIsSetUp,
): Promise<boolean> {
  try {
    return (await syncs(bus)) && (await takeCheckpoint(db));
  } catch {
    return false;
  }
}
