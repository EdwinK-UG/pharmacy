import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';

/**
 * Automatic batch ids (P1). Some supplier invoices carry no batch number and some packs do not
 * either. Rather than stop the delivery, the owner may allow the app to make one up
 * (`receiving.autoBatchId`, on by default): `NB-<supplier>-<yyyymmdd>-<n>`.
 *
 * Such a batch is FLAGGED (`batch_auto`) in the data and on screen. The expiry date is still
 * required (FEFO and the expiry blocks need it). A recall by batch number cannot find an
 * automatic batch: its number means nothing outside this pharmacy.
 */

export const AUTO_BATCH_PREFIX = 'NB-';

/** First letters of the supplier's name, upper case, up to 4 ("Kampala Pharma Distributors" -> "KAMP"). */
export function supplierShortCode(name: string | null | undefined): string {
  const letters = (name ?? '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
  return letters.slice(0, 4) || 'SUP';
}

/** `NB-KAMP-20261202-1`. `dateIso` is `YYYY-MM-DD`. */
export function autoBatchNo(supplierShort: string, dateIso: string, n: number): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) throw new Error('Auto batch date must be YYYY-MM-DD');
  if (!Number.isInteger(n) || n < 1) throw new Error('Auto batch sequence starts at 1');
  return `${AUTO_BATCH_PREFIX}${supplierShort}-${dateIso.replaceAll('-', '')}-${String(n)}`;
}

export function isAutoBatchNo(batchNo: string): boolean {
  return /^NB-[A-Z0-9]{1,8}-\d{8}-\d+$/.test(batchNo);
}

/**
 * The next free sequence number for this supplier and day: one more than the highest already used
 * by a batch number with the same prefix (so two deliveries on the same day never share an id).
 */
export async function nextAutoBatchSeq(
  db: Kysely<LedgerDatabase>,
  supplierShort: string,
  dateIso: string,
): Promise<number> {
  const prefix = autoBatchNo(supplierShort, dateIso, 1).replace(/1$/, '');
  const rows = await db
    .selectFrom('batches')
    .select('batch_no')
    .where('batch_no', 'like', `${prefix}%`)
    .execute();
  let max = 0;
  for (const r of rows) {
    const tail = r.batch_no.slice(prefix.length);
    if (/^\d+$/.test(tail)) max = Math.max(max, Number(tail));
  }
  return max + 1;
}
