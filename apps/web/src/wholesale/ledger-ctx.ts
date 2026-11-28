import type { CommandContext } from '@dawa/core';
import { getAppLedger } from '../db/client.js';

/** Command context for desk actions. Replaced by the signed-in user from M10. */
export async function deskContext(
  extra: Partial<CommandContext> = {},
): Promise<{ ctx: CommandContext; handle: Awaited<ReturnType<typeof getAppLedger>> }> {
  const handle = await getAppLedger();
  return {
    handle,
    ctx: {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId: handle.deviceId,
      actorUserId: 'usr-counter',
      ...extra,
    },
  };
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
