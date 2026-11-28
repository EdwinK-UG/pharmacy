import { buildDataExport } from '@dawa/core';
import { getCurrentUser } from '../auth/session.js';
import { getAppLedger } from '../db/client.js';
import { getLicenceStatus } from './store.js';

/**
 * "Export my data": always available, whatever the licence state (PLAN §14.3 "Never lock data").
 * Reads the database directly (no command is dispatched), so no licence rule can refuse it, and
 * stamps the file with the licence-ID watermark.
 */
export async function downloadAllData(): Promise<{ fileName: string; opCount: number }> {
  const { db, deviceId } = await getAppLedger();
  const { fileName, json, opCount } = await buildDataExport(db, {
    deviceId,
    nowMs: Date.now(),
    // Once the pharmacy has users, only a signed-in holder of `data.export` (the owner by default)
    // may export: the file holds every customer and sale. Licence state is not consulted.
    actorUserId: getCurrentUser()?.id ?? null,
    verifiedLicenceId: getLicenceStatus()?.licenceId ?? null,
  });
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return { fileName, opCount };
}
