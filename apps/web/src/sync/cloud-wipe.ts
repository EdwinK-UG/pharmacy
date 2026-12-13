/**
 * A wipe of the pharmacy's cloud copy waits 24 hours on the relay (ADR-026, Wipe): every till
 * shows it and an owner can cancel it there. Kept apart from the components so it can be tested.
 */
import type { AuthContextValue } from '../auth/context.js';

/** The banner's words: who asked, and when it happens unless cancelled. */
export function pendingWipeText(by: string, due: number): string {
  const when = new Date(due).toLocaleString('en-GB', { timeZone: 'Africa/Kampala' });
  return `${by} asked to delete the cloud copy of this pharmacy's records. It will be deleted after ${when} unless you cancel. Records on the tills stay.`;
}

/** Cancels the waiting wipe with an owner's PIN (any active owner: staff may be signed in). */
export async function cancelWipeWithOwnerPin(input: {
  auth: Pick<AuthContextValue, 'user' | 'service'>;
  cancel: () => Promise<'cancelled' | 'none'>;
  pin: string;
}): Promise<'cancelled' | 'wrong_pin' | 'none'> {
  const { auth } = input;
  const owners =
    auth.user?.role === 'owner'
      ? [auth.user]
      : (await auth.service.listUsers({ activeOnly: true })).filter((u) => u.role === 'owner');
  for (const o of owners) {
    if ((await auth.service.verifyPin(o.id, input.pin)).ok) return input.cancel();
  }
  return 'wrong_pin';
}
