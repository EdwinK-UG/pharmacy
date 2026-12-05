/**
 * Requests by a newer device to remove an older one (ADR-026): which one concerns this device, and
 * cancelling with an owner's PIN. Kept apart from the components so they can be tested.
 */
import type { CommandContext } from '@dawa/core';
import type { RemovalRequestInfo } from '@dawa/sync';
import type { AuthContextValue } from '../auth/context.js';

/** The request to remove THIS device's key, if any (a request for an older key is not ours). */
export function requestForThisDevice(
  requests: readonly RemovalRequestInfo[],
  deviceId: string | null,
  pubKey: string,
): RemovalRequestInfo | null {
  return requests.find((r) => r.deviceId === deviceId && r.pubKey === pubKey) ?? null;
}

/**
 * Cancels a request with an owner's PIN (any active owner: staff may be signed in), and records
 * it as that owner. The cancel is its own call to the cloud: it works while sync is blocked.
 */
export async function cancelWithOwnerPin(input: {
  auth: Pick<AuthContextValue, 'user' | 'service' | 'context'>;
  cancel: (deviceId: string) => Promise<'cancelled' | 'removed' | 'none'>;
  dispatch: (cmd: unknown, ctx: CommandContext) => Promise<unknown>;
  request: RemovalRequestInfo;
  pin: string;
  now?: () => number;
}): Promise<'cancelled' | 'wrong_pin' | 'removed' | 'none'> {
  const { auth, request } = input;
  const owners =
    auth.user?.role === 'owner'
      ? [auth.user]
      : (await auth.service.listUsers({ activeOnly: true })).filter((u) => u.role === 'owner');
  let owner: string | null = null;
  for (const o of owners) {
    if ((await auth.service.verifyPin(o.id, input.pin)).ok) {
      owner = o.id;
      break;
    }
  }
  if (!owner) return 'wrong_pin';
  const outcome = await input.cancel(request.deviceId);
  // Nothing was cancelled (too late, or it had lapsed): nothing to record.
  if (outcome !== 'cancelled') return outcome;
  await input
    .dispatch(
      {
        type: 'sync.device_removed',
        payload: {
          deviceId: request.deviceId,
          pubKey: request.pubKey,
          reason: request.reason,
          lastSeq: 0,
          removedAt: new Date((input.now ?? Date.now)()).toISOString(),
          stage: 'cancelled',
        },
      },
      await auth.context({ actorUserId: owner }),
    )
    .catch(() => undefined);
  return 'cancelled';
}
