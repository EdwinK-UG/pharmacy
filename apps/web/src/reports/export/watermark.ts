import { exportMetadata, type ExportMetadata } from '@dawa/core';
import { getAppLedger } from '../../db/client.js';
import { getLicenceStatus } from '../../licence/store.js';
import { testStamp } from '../../test-build.js';

/**
 * The licence-ID watermark every export carries (PLAN §14.3 layer 4, M11 carry-over). It comes from
 * the same `exportMetadata` as the data export and backups, so a leaked or resold spreadsheet or
 * PDF can be traced to its source licence. The reference is the report and its period, so the tag
 * is specific to this file.
 */
export async function reportExportMetadata(
  reference: string,
  nowMs: number,
): Promise<ExportMetadata> {
  const { db, deviceId } = await getAppLedger();
  return exportMetadata(db, 'report', reference, {
    deviceId,
    nowMs,
    verifiedLicenceId: getLicenceStatus()?.licenceId ?? null,
    testStamp: testStamp(),
  });
}
