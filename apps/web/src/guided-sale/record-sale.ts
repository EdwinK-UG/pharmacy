/**
 * Writes one `guided_sale.recorded` op after a sale, off the checkout path: the till calls this
 * with a dynamic import after the receipt is done, and never waits for it. A failure here never
 * touches the sale; it only means this sale is missing from the coaching report.
 */
import { buildGuidedSaleRecord, type GuidedSaleDraft } from '@dawa/core';
import { getAppLedger } from '../db/client.js';

export async function recordGuidedSale(input: {
  draft: GuidedSaleDraft;
  saleId: string;
  mode: 'full' | 'light';
  actorUserId: string;
  nowMs?: number;
}): Promise<void> {
  const nowMs = input.nowMs ?? Date.now();
  const { bus, deviceId } = await getAppLedger();
  await bus.dispatch(
    {
      type: 'guided_sale.recorded',
      payload: buildGuidedSaleRecord({
        draft: input.draft,
        saleId: input.saleId,
        at: new Date(nowMs).toISOString(),
        mode: input.mode,
      }),
    },
    {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId,
      actorUserId: input.actorUserId,
      nowMs,
    },
  );
}
