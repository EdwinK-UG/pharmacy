/**
 * A device that belongs to a pharmacy's shared ledger must never set up its own owner: the owner and
 * the other users come from the other devices by sync. A second owner made here would split the
 * pharmacy (two "first" owners, and a device whose sign-in the others do not know).
 *
 * It belongs to one when it holds the pharmacy's sync key or is joining by its code, and its licence
 * lists another device. Such a device with no users yet waits for them instead of offering first-run
 * setup. A device on its own (no key, or the only device on its licence) sets up as before.
 */
export function mustNotSetUpOwner(state: {
  /** The devices the installed licence lists. */
  devices: ReadonlyArray<{ deviceId: string }>;
  deviceId: string;
  /** This device holds the pharmacy's sync key. */
  hasSyncKey: boolean;
  /** This device is joining by a pharmacy's code. */
  joining: boolean;
}): boolean {
  if (!state.hasSyncKey && !state.joining) return false;
  return state.devices.some((d) => d.deviceId !== state.deviceId);
}
