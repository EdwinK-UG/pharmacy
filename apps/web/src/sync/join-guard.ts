import { loadSyncSecret, pendingJoin } from './sync-key.js';

/** Without users, only a device with no evidence of a join can set up an owner. */
async function belongsToSharedPharmacy(readLicence: () => Promise<unknown>): Promise<boolean> {
  try {
    await readLicence();
    return loadSyncSecret(undefined, true) !== null || pendingJoin(true) !== null;
  } catch {
    // A failed read cannot establish that this is a fresh device.
    return true;
  }
}

export async function ownerSetupPhase(
  hasUsers: boolean,
  readLicence: () => Promise<unknown>,
): Promise<'ready' | 'awaiting_data' | 'first_run'> {
  if (hasUsers) return 'ready';
  if (await belongsToSharedPharmacy(readLicence)) return 'awaiting_data';
  return 'first_run';
}
