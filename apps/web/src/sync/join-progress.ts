import type { AppLedgerHandle } from '../db/client.js';
import type { LanStatus } from './lan/lan-service.js';
import type { SyncStatus } from './service.js';

/** Count committed changes from the pharmacy even after an empty round or a restart. */
export async function countJoinChanges(
  db: AppLedgerHandle['db'],
  deviceId: string,
): Promise<number> {
  const row = await db
    .selectFrom('ops')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('device_id', '!=', deviceId)
    .executeTakeFirstOrThrow();
  return Number(row.count);
}

export function joinRoundComplete(
  cloud: Pick<SyncStatus, 'state' | 'lastSyncedAt' | 'block' | 'replayPending'>,
  lan: Pick<LanStatus, 'lastSyncedAt' | 'connected' | 'problem' | 'historyProgress'>,
): boolean {
  if (cloud.replayPending) return false;
  return (
    (cloud.state === 'idle' && cloud.lastSyncedAt !== null && !cloud.block) ||
    (lan.connected && lan.lastSyncedAt !== null && !lan.problem && !lan.historyProgress)
  );
}
