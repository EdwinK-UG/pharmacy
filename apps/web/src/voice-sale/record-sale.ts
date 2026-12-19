/**
 * Writes one `voice_sale.recorded` op after a sale, off the checkout path: the till calls this
 * with a dynamic import after the receipt is done, and never waits for it. A failure here never
 * blocks or touches the sale.
 */
import { buildVoiceSaleRecord, type VoiceSaleDraftRecord } from '@dawa/core';
import { getAppLedger } from '../db/client.js';

export async function recordVoiceSale(input: {
  draft: VoiceSaleDraftRecord;
  saleId: string;
  actorUserId: string;
  nowMs?: number;
}): Promise<void> {
  const nowMs = input.nowMs ?? Date.now();
  const { bus, deviceId } = await getAppLedger();
  await bus.dispatch(
    {
      type: 'voice_sale.recorded',
      payload: buildVoiceSaleRecord({
        draft: input.draft,
        saleId: input.saleId,
        at: new Date(nowMs).toISOString(),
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
