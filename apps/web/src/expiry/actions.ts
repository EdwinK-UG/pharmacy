import {
  acknowledgeExpiry,
  ExpiryAckError,
  generateUlid,
  type BannerBatch,
  type CommandContext,
  type ExpiryAckAction,
} from '@dawa/core';
import { currentUserId } from '../alerts/user.js';
import { getAppLedger } from '../db/client.js';

/**
 * Answers the expiry banner for one batch. Where a flow already exists it is the same op that flow
 * writes (quarantine: `batch.status_changed`, the Quarantine desk's own change; return and
 * write-off: `stock.moved`), so the usual permissions, approvals and audit apply. "Discount to
 * clear" only records the choice: the price itself is changed in Products.
 *
 * The stock change is written first and the answer second, so a refused change (no permission, no
 * approver) leaves the banner as it was.
 */
export async function answerExpiry(
  batch: BannerBatch,
  action: ExpiryAckAction,
  approverUserId: string | null,
): Promise<void> {
  const { bus, deviceId } = await getAppLedger();
  const nowMs = Date.now();
  const ctx: CommandContext = {
    tenantId: 'ten-local',
    branchId: 'br-main',
    deviceId,
    actorUserId: currentUserId(),
    ...(approverUserId ? { approverUserId } : {}),
    nowMs,
  };
  const what = batch.tier === 'expired' ? 'Expired stock' : 'Near expiry';
  if (action === 'quarantine') {
    await bus.dispatch(
      {
        type: 'batch.status_changed',
        payload: {
          batchId: batch.batchId,
          status: 'quarantined',
          reason: `${what}: moved out of sale`,
        },
      },
      ctx,
    );
  } else if (action === 'return_to_supplier' || action === 'write_off') {
    await bus.dispatch(
      {
        type: 'stock.moved',
        payload: {
          movementId: `mov-${generateUlid()}`,
          batchId: batch.batchId,
          productId: batch.productId,
          qtyBase: -batch.qtyBase,
          movementType: action === 'write_off' ? 'expire_writeoff' : 'return_supplier',
          refType: 'expiry_banner',
          refId: batch.batchId,
          reason:
            action === 'write_off'
              ? `${what}: written off`
              : `${what}: returned to ${batch.supplier ?? 'supplier'}`,
        },
      },
      { ...ctx, nowMs: nowMs + 1 },
    );
  }
  try {
    await acknowledgeExpiry(
      bus,
      { ...ctx, nowMs: nowMs + 2 },
      {
        batchId: batch.batchId,
        tier: batch.tier,
        action,
      },
    );
  } catch (err) {
    // Two tabs (or a double click) answered first: the batch is dealt with either way.
    if (!(err instanceof ExpiryAckError)) throw err;
    if (action === 'leave_on_shelf' || action === 'discount') throw err;
  }
}

export const ACTION_LABEL: Record<ExpiryAckAction, string> = {
  return_to_supplier: 'Return to supplier',
  quarantine: 'Quarantine / move out of sale',
  discount: 'Discount to clear',
  leave_on_shelf: 'Checked: leave on shelf',
  write_off: 'Write off',
};
