import type { LedgerDatabase } from '@dawa/db';
import { sql, type Transaction } from 'kysely';
import { loadSettings } from '../settings.js';
import type { GuidedSaleRecordedPayload } from './record.js';

export class GuidedSaleRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GuidedSaleRecordError';
  }
}

/**
 * Local checks before a `guided_sale.recorded` op is written (command bus): the feature is on, and
 * the record belongs to a completed sale that the same person just made, and that sale has no record
 * yet. Ops arriving by sync are
 * not re-checked here (as for every guard), only validated by their schema.
 */
function sinceHlc(createdAt: string): string {
  const ms = Date.parse(createdAt);
  if (!Number.isFinite(ms)) return '';
  return String(Math.max(0, ms - 86_400_000)).padStart(13, '0');
}

export async function guardGuidedSaleRecorded(
  trx: Transaction<LedgerDatabase>,
  payload: GuidedSaleRecordedPayload,
  actorUserId: string,
): Promise<void> {
  const settings = await loadSettings(trx);
  if (!settings.guidedSale.enabled) {
    throw new GuidedSaleRecordError('The guided sale is switched off.');
  }
  const sale = await trx
    .selectFrom('sales')
    .select(['cashier_id', 'status', 'created_at'])
    .where('id', '=', payload.saleId)
    .executeTakeFirst();
  if (!sale) throw new GuidedSaleRecordError('That sale was not found.');
  if (sale.status !== 'completed') {
    throw new GuidedSaleRecordError('Only a completed sale can have its guide recorded.');
  }
  if (sale.cashier_id !== actorUserId) {
    throw new GuidedSaleRecordError('Only the person who made the sale can record its guide.');
  }
  const already = await trx
    .selectFrom('ops')
    .select('hlc')
    .where('type', '=', 'guided_sale.recorded')
    // Only records written since the sale (a day earlier, for clocks that are off) are scanned,
    // through the (type, hlc) index, not every guided record ever written.
    .where('hlc', '>=', sinceHlc(sale.created_at))
    .where(sql<boolean>`json_extract(payload, '$.saleId') = ${payload.saleId}`)
    .limit(1)
    .executeTakeFirst();
  if (already) throw new GuidedSaleRecordError('This sale already has its guide recorded.');
}
