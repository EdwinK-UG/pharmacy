import { loadSyncSecret, pendingJoin } from './sync-key.js';

/** Without users, only a device with no evidence of a join can set up an owner. */
type ReadLicence = () => Promise<{ licence: { licenceId: string } | null } | null>;

async function belongsToSharedPharmacy(readLicence: ReadLicence): Promise<boolean> {
  try {
    const licenceId = (await readLicence())?.licence?.licenceId;
    return loadSyncSecret(licenceId, true) !== null || pendingJoin(true) !== null;
  } catch {
    // A failed read cannot establish that this is a fresh device.
    return true;
  }
}

export async function ownerSetupPhase(
  hasUsers: boolean,
  readLicence: ReadLicence,
  ownerResetId?: string,
): Promise<'ready' | 'awaiting_data' | 'first_run'> {
  if (hasUsers) return 'ready';
  if (ownerResetId) {
    try {
      const licenceId = (await readLicence())?.licence?.licenceId;
      if (
        licenceId &&
        !pendingJoin(true) &&
        loadSyncSecret(licenceId, true)?.historyReset?.id === ownerResetId
      ) {
        return 'first_run';
      }
    } catch {
      return 'awaiting_data';
    }
  }
  if (await belongsToSharedPharmacy(readLicence)) return 'awaiting_data';
  return 'first_run';
}
