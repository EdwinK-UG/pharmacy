import type { LedgerDatabase } from '@dawa/db';
import { sql, type Transaction } from 'kysely';
import { loadRoleTableFrom } from '../auth.js';
import { roleCan } from '../permissions.js';
import { loadSettings } from '../settings.js';
import type { VoiceSaleRecordedPayload } from './record.js';

export class VoiceSaleRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VoiceSaleRecordError';
  }
}

function sinceHlc(createdAt: string): string {
  const ms = Date.parse(createdAt);
  if (!Number.isFinite(ms)) return '';
  return String(Math.max(0, ms - 86_400_000)).padStart(13, '0');
}

/**
 * Local command-bus guard before a `voice_sale.recorded` op is written:
 * - `voiceSale.enabled` is switched on for this pharmacy
 * - the sale exists and is `completed`
 * - the actor is the cashier who made the sale
 * - at most one `voice_sale.recorded` op per sale
 *
 * Replicated entries are historical evidence only. Staff and sales may arrive separately.
 * Never use a replicated entry as authorization or as a verified dispense record.
 */
export async function guardVoiceSaleRecorded(
  trx: Transaction<LedgerDatabase>,
  payload: VoiceSaleRecordedPayload,
  actorUserId: string,
): Promise<void> {
  const settings = await loadSettings(trx);
  if (!settings.voiceSale.enabled) {
    throw new VoiceSaleRecordError('Voice sale is switched off.');
  }
  const sale = await trx
    .selectFrom('sales')
    .select(['cashier_id', 'status', 'created_at'])
    .where('id', '=', payload.saleId)
    .executeTakeFirst();
  if (!sale) throw new VoiceSaleRecordError('That sale was not found.');
  if (sale.status !== 'completed') {
    throw new VoiceSaleRecordError('Only a completed sale can have a voice sale recorded.');
  }
  if (sale.cashier_id !== actorUserId) {
    throw new VoiceSaleRecordError('Only the person who made the sale can record its voice sale.');
  }
  const sold = await trx
    .selectFrom('sale_lines')
    .select(['product_id', 'unit_level', 'qty_base'])
    .where('sale_id', '=', payload.saleId)
    .execute();
  const remaining = new Map<string, number>();
  const key = (product: string, unit: string) => JSON.stringify([product, unit]);
  for (const row of sold) {
    const k = key(row.product_id, row.unit_level);
    remaining.set(k, (remaining.get(k) ?? 0) + row.qty_base);
  }
  const approvers = new Set<string>();
  for (const line of payload.lines) {
    const k = key(line.productId, line.finalUnitLevel);
    const left = (remaining.get(k) ?? 0) - line.finalQtyBase;
    if (left < 0)
      throw new VoiceSaleRecordError(
        'Confirmed items and units must be present in the completed sale.',
      );
    remaining.set(k, left);
    if (line.approverUserId) approvers.add(line.approverUserId);
  }
  if (approvers.size) {
    const table = await loadRoleTableFrom(trx);
    const users = await trx
      .selectFrom('users')
      .select(['id', 'role'])
      .where('active', '=', 1)
      .where('id', 'in', [...approvers])
      .execute();
    if (
      users.length !== approvers.size ||
      users.some(
        (u) =>
          (u.role !== 'owner' && u.role !== 'pharmacist') ||
          !roleCan(table, u.role, 'duty.sign_in'),
      )
    ) {
      throw new VoiceSaleRecordError('Unknown or unauthorized voice approver.');
    }
  }
  const already = await trx
    .selectFrom('ops')
    .select('hlc')
    .where('type', '=', 'voice_sale.recorded')
    .where('hlc', '>=', sinceHlc(sale.created_at))
    .where(sql<boolean>`json_extract(payload, '$.saleId') = ${payload.saleId}`)
    .limit(1)
    .executeTakeFirst();
  if (already) throw new VoiceSaleRecordError('This sale already has a voice sale recorded.');
}
