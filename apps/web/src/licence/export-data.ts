import { buildDataExport } from '@dawa/core';
import { getCurrentUser } from '../auth/session.js';
import { saveFile } from '../files/save-file.js';
import { getAppLedger } from '../db/client.js';
import { testStamp } from '../test-build.js';
import { getLicenceStatus } from './store.js';

/**
 * "Export my data": always available, whatever the licence state (PLAN §14.3 "Never lock data").
 * Reads the database directly (no command is dispatched), so no licence rule can refuse it, and
 * stamps the file with the licence-ID watermark.
 */
export async function downloadAllData(): Promise<{
  fileName: string;
  opCount: number;
  savedTo: string | null;
}> {
  const { db, deviceId } = await getAppLedger();
  const { fileName, json, opCount } = await buildDataExport(db, {
    deviceId,
    nowMs: Date.now(),
    // Once the pharmacy has users, only a signed-in holder of `data.export` (the owner by default)
    // may export: the file holds every customer and sale. Licence state is not consulted.
    actorUserId: getCurrentUser()?.id ?? null,
    verifiedLicenceId: getLicenceStatus()?.licenceId ?? null,
    testStamp: testStamp(),
  });
  const saved = await saveFile(fileName, json, 'application/json');
  return { fileName, opCount, savedTo: saved.savedTo };
}
