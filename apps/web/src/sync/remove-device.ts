/**
 * The owner removes a device in the app, or this device retires itself (ADR-026): a removal
 * notice, signed with THIS device's key, carrying the removed device's last change the cloud
 * holds. The cloud blocks that device as it takes the notice, and every till refuses its later
 * changes. The vendor's licence revision (which frees the seat) follows.
 */
import { signRemovalNotice, type RemovalNotice, type RemovalReason } from '@dawa/licensing';
import type { HeadsResponse } from '@dawa/sync';

export interface RemovalTransport {
  heads(): Promise<HeadsResponse>;
  postRemoval(notice: RemovalNotice): Promise<{ notice: RemovalNotice; duplicate: boolean }>;
}

/** How often a notice is signed again because the device sent more meanwhile. */
const BOUND_ATTEMPTS = 3;

/**
 * Signs and sends the notice. Its bound is the cloud's head of that device; if the device sent
 * more before the notice arrived, the cloud answers with its new head (`removal_bound`) and the
 * notice is signed again with that, a few times at most. Anything else is thrown as is.
 */
export async function sendRemovalNotice(input: {
  transport: RemovalTransport;
  licenceId: string;
  /** This device (it signs). */
  by: string;
  secretKeyHex: string;
  target: { deviceId: string; pubKey: string };
  reason: RemovalReason;
  now: () => number;
}): Promise<RemovalNotice> {
  const heads = await input.transport.heads();
  let lastSeq = heads.devices[input.target.deviceId] ?? 0;
  let lastHash = lastSeq > 0 ? (heads.hashes[input.target.deviceId] ?? '') : '';
  for (let attempt = 1; ; attempt++) {
    const notice = signRemovalNotice(
      {
        v: 1,
        licenceId: input.licenceId,
        deviceId: input.target.deviceId,
        pubKey: input.target.pubKey,
        lastSeq,
        lastHash,
        reason: input.reason,
        by: input.by,
        at: new Date(input.now()).toISOString(),
      },
      input.secretKeyHex,
    );
    try {
      return (await input.transport.postRemoval(notice)).notice;
    } catch (e) {
      const err = e as { code?: unknown; high?: unknown; highHash?: unknown };
      if (err.code !== 'removal_bound' || attempt >= BOUND_ATTEMPTS) throw e;
      lastSeq = typeof err.high === 'number' ? err.high : 0;
      lastHash = lastSeq > 0 && typeof err.highHash === 'string' ? err.highHash : '';
    }
  }
}

/** Kept on a device that was retired or removed: the app shows the "removed" screen, not the till. */
const RETIRED_KEY = 'dawa.sync.removed';

export interface RemovedMark {
  licenceId: string;
  deviceId: string;
  /** `retired`: this device retired itself; `removed`: the owner removed it from another device. */
  how: 'retired' | 'removed';
  at: string;
}

export function readRemovedMark(licenceId: string, deviceId: string): RemovedMark | null {
  try {
    const raw = localStorage.getItem(RETIRED_KEY);
    if (!raw) return null;
    const m = JSON.parse(raw) as RemovedMark;
    return m.licenceId === licenceId && m.deviceId === deviceId ? m : null;
  } catch {
    return null;
  }
}

const markListeners = new Set<() => void>();

export function writeRemovedMark(mark: RemovedMark): void {
  try {
    localStorage.setItem(RETIRED_KEY, JSON.stringify(mark));
  } catch {
    // A private window: the cloud still refuses this device; the screen shows until a reload.
  }
  for (const l of markListeners) l();
}

export function onRemovedMark(listener: () => void): () => void {
  markListeners.add(listener);
  return () => markListeners.delete(listener);
}

/** Plain words for the reasons the owner picks from (UI copy, ADR-026). */
export const REMOVAL_REASON_TEXT: Record<
  Exclude<RemovalReason, 'retired'>,
  {
    label: string;
    effect: string;
  }
> = {
  lost: {
    label: 'Lost or stolen',
    effect:
      "We'll block it now. Any sales it made while offline and never sent are lost. Ask DawaTill to change your pharmacy's sync key too.",
  },
  broken: {
    label: 'Broken',
    effect: "We'll block it now. Any sales it made while offline and never sent are lost.",
  },
  replaced: {
    label: 'Replacing it',
    effect:
      'If the old one still switches on, open DawaTill on it and tap Retire this device instead: nothing is lost that way.',
  },
};
