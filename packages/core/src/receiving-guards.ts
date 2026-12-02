import type { LedgerDatabase } from '@dawa/db';
import type { Transaction } from 'kysely';
import { isAutoBatchNo } from './auto-batch.js';
import type { LedgerOpPayloadMap } from './ops.js';
import { guardExpiryForKind } from './product-kind.js';
import type { AppSettings } from './settings.js';

/**
 * A goods received note may carry an AUTOMATIC batch id only when the owner allows it
 * (`receiving.autoBatchId`) and only in the shape the app makes (`NB-<code>-<yyyymmdd>-<n>`), so
 * a typed batch number can never be passed off as automatic, or the other way round. Expiry is
 * checked as before: an automatic batch still needs a real expiry date.
 */
export async function guardGrnAutoBatches(
  trx: Transaction<LedgerDatabase>,
  grn: LedgerOpPayloadMap['grn.posted'],
  settings: AppSettings,
): Promise<void> {
  for (const line of grn.lines) {
    await guardExpiryForKind(trx, line.productId, line.expiryDate, `Line "${line.description}"`);
    if (!line.batchAuto) continue;
    if (!settings.receiving.autoBatchId) {
      throw new Error(
        `Line "${line.description}": automatic batch ids are switched off (Settings, Receiving). Enter the batch number from the pack.`,
      );
    }
    if (!isAutoBatchNo(line.batchNo)) {
      throw new Error(
        `Line "${line.description}": an automatic batch id must look like NB-<code>-<yyyymmdd>-<n>`,
      );
    }
  }
}
