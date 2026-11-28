import type { LedgerDatabase } from '@dawa/db';
import type { Transaction } from 'kysely';
import type { LedgerOpPayloadMap, LedgerOpType } from './ops.js';

type Trx = Transaction<LedgerDatabase>;

/**
 * Thrown when an alert or outbox command no longer matches the stored state: the alert is
 * already open at that tier, already resolved, or the message was already queued. It is the
 * command layer's deduplication, so two tabs (or a retry) can never produce two alerts or two
 * e-mails for one event. Callers that race on purpose (the evaluator) ignore it.
 */
export class NotificationStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotificationStateError';
  }
}

export const NOTIFICATION_OP_TYPES: readonly LedgerOpType[] = [
  'alert_rule.set',
  'alert.raised',
  'alert.resolved',
  'alert.dismissed',
  'outbox.queued',
  'outbox.status_changed',
];

/** Validates the alert / outbox ops against the current projections (inside the dispatch txn). */
export async function guardNotificationOp(
  trx: Trx,
  type: LedgerOpType,
  payload: unknown,
  deviceId: string,
): Promise<void> {
  switch (type) {
    case 'alert_rule.set': {
      const p = payload as LedgerOpPayloadMap['alert_rule.set'];
      if (p.scopeType !== 'product') return;
      const unit =
        p.kind === 'stock'
          ? await trx
              .selectFrom('product_units')
              .select('level')
              .where('product_id', '=', p.scopeId ?? '')
              .where('level', '=', p.params.unitLevel)
              .executeTakeFirst()
          : undefined;
      const product = await trx
        .selectFrom('products')
        .select('id')
        .where('id', '=', p.scopeId ?? '')
        .executeTakeFirst();
      if (!product) throw new NotificationStateError(`Unknown product: ${p.scopeId ?? ''}`);
      if (p.kind === 'stock' && !unit) {
        throw new NotificationStateError(
          `Product ${p.scopeId ?? ''} has no unit "${p.params.unitLevel}"`,
        );
      }
      return;
    }
    case 'alert.raised': {
      const p = payload as LedgerOpPayloadMap['alert.raised'];
      const row = await trx
        .selectFrom('alerts')
        .select(['status', 'tier'])
        .where('dedupe_key', '=', p.dedupeKey)
        .executeTakeFirst();
      const live = row && row.status !== 'resolved' ? row : undefined;
      if (p.change === 'new' && live) {
        throw new NotificationStateError(`Alert ${p.dedupeKey} is already ${live.status}`);
      }
      if (p.change === 'escalated' && (!live || p.tier <= live.tier)) {
        throw new NotificationStateError(
          `Alert ${p.dedupeKey} cannot escalate to tier ${String(p.tier)}`,
        );
      }
      if (p.change === 'downgraded' && (!live || p.tier >= live.tier)) {
        throw new NotificationStateError(
          `Alert ${p.dedupeKey} cannot be downgraded to tier ${String(p.tier)}`,
        );
      }
      return;
    }
    case 'alert.resolved': {
      const p = payload as LedgerOpPayloadMap['alert.resolved'];
      const row = await trx
        .selectFrom('alerts')
        .select('status')
        .where('dedupe_key', '=', p.dedupeKey)
        .executeTakeFirst();
      if (!row || row.status === 'resolved') {
        throw new NotificationStateError(`Alert ${p.dedupeKey} is not open`);
      }
      return;
    }
    case 'alert.dismissed': {
      const p = payload as LedgerOpPayloadMap['alert.dismissed'];
      const row = await trx
        .selectFrom('alerts')
        .select('status')
        .where('dedupe_key', '=', p.dedupeKey)
        .executeTakeFirst();
      if (row?.status !== 'open') {
        throw new NotificationStateError(`Alert ${p.dedupeKey} is not open`);
      }
      return;
    }
    case 'outbox.queued': {
      const p = payload as LedgerOpPayloadMap['outbox.queued'];
      const row = await trx
        .selectFrom('notification_outbox')
        .select('id')
        .where((eb) => eb.or([eb('dedupe_key', '=', p.dedupeKey), eb('id', '=', p.outboxId)]))
        .executeTakeFirst();
      if (row) throw new NotificationStateError(`Message ${p.dedupeKey} is already queued`);
      return;
    }
    case 'outbox.status_changed': {
      const p = payload as LedgerOpPayloadMap['outbox.status_changed'];
      const row = await trx
        .selectFrom('notification_outbox')
        .select(['status', 'device_id'])
        .where('id', '=', p.outboxId)
        .executeTakeFirst();
      if (!row) throw new NotificationStateError(`Unknown outbox message: ${p.outboxId}`);
      if (row.device_id !== deviceId) {
        throw new NotificationStateError('Only the device that queued a message can deliver it');
      }
      if (row.status === 'sent') {
        throw new NotificationStateError('A sent message cannot change state');
      }
      return;
    }
    default:
      return;
  }
}
