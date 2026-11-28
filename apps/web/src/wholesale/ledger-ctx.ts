import type { CommandContext } from '@dawa/core';
import { actorId } from '../auth/session.js';
import { getAppLedger } from '../db/client.js';

/** Command context for desk actions, issued as the signed-in user (M10). */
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
      actorUserId: actorId(),
      ...extra,
    },
  };
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
