/**
 * What the Devices list says about another device of the pharmacy: whether it has really got the
 * pharmacy's data. A device that is listed on the licence but has never finished a sync round is
 * not "joined" yet (a join can stall, for example with no internet on the new device).
 *
 * The proof is its signed head beacon on the relay: a till publishes one only after a round that
 * was not blocked, listing the devices whose ops it holds. Holding another device's ops means it
 * received the pharmacy's data. The first device of a pharmacy holds only its own until another
 * joins, so its own beacon is enough for it.
 */
export type DeviceSyncState = 'synced' | 'waiting' | 'not_synced' | 'unknown';

export function deviceStatusText(
  state: DeviceSyncState,
  currentDevice: boolean,
  removed: boolean,
  lastSeenMs: number | null,
): string {
  if (removed) return 'Removed. Its seat is freed automatically.';
  if (!currentDevice && (state === 'waiting' || state === 'not_synced'))
    return 'Added, waiting for its first sync';
  return lastSeenMs
    ? `Last change ${new Date(lastSeenMs).toLocaleString('en-GB', { timeZone: 'Africa/Kampala' })}`
    : 'No changes received yet';
}

/** After this long without a first sync, the list says the device has not synced yet. */
export const FIRST_SYNC_GRACE_MS = 30 * 60_000;

export function deviceSyncState(input: {
  deviceId: string;
  activatedAt: string | null;
  /** The earliest activation on the licence (the pharmacy's first device). */
  firstActivatedAt: string | null;
  /** The relay's beacons, or null when they could not be read (offline, no cloud sync). */
  beacons: ReadonlyArray<{ deviceId: string; holds: readonly string[] }> | null;
  nowMs: number;
}): DeviceSyncState {
  if (input.beacons === null) return 'unknown';
  const own = input.beacons.find((b) => b.deviceId === input.deviceId);
  if (own) {
    const first = input.activatedAt !== null && input.activatedAt === input.firstActivatedAt;
    if (first || own.holds.some((d) => d !== input.deviceId)) return 'synced';
  }
  const since = input.activatedAt === null ? NaN : Date.parse(input.activatedAt);
  if (Number.isFinite(since) && input.nowMs - since >= FIRST_SYNC_GRACE_MS) return 'not_synced';
  return 'waiting';
}
