import { buildDataExport } from '@dawa/core';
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
