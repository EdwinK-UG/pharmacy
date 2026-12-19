/**
 * The owner's password, typed again for the owner's own screens (backups, the licence and data
 * export, devices, start over, move in, owner settings). Typing it once covers those screens for
 * a while; a sign-in, a lock or a switch of user starts over, so a PIN alone never opens them.
 * Kept in memory only: a reload asks again.
 *
 * The same password unlocks the person's signing key (ADR-035, auth/signing.ts); the unlocked key
 * is kept here with the confirmation, and goes with it.
 */

/** How long one confirmation lasts. */
export const OWNER_CONFIRM_MS = 15 * 60_000;

let confirmed: { userId: string; untilMs: number; signingSecret: string | null } | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

/** The password was typed by `userId` just now; `signingSecret` is their unlocked signing key. */
export function markOwnerConfirmed(
  userId: string,
  nowMs = Date.now(),
  signingSecret: string | null = null,
): void {
  const keep = confirmed?.userId === userId ? confirmed.signingSecret : null;
  confirmed = { userId, untilMs: nowMs + OWNER_CONFIRM_MS, signingSecret: signingSecret ?? keep };
  notify();
}

/** `userId`'s unlocked signing key, while their confirmation lasts. */
export function heldSigningSecret(userId: string, nowMs = Date.now()): string | null {
  return isOwnerConfirmed(userId, nowMs) ? (confirmed?.signingSecret ?? null) : null;
}

/** Called on every sign-in, sign-out, lock and switch of user. */
export function clearOwnerConfirm(): void {
  if (confirmed === null) return;
  confirmed = null;
  notify();
}

export function isOwnerConfirmed(userId: string | null | undefined, nowMs = Date.now()): boolean {
  return confirmed !== null && confirmed.userId === userId && nowMs < confirmed.untilMs;
}

export function remainingOwnerConfirmation(userId: string): number {
  return confirmed?.userId === userId ? Math.max(0, confirmed.untilMs - Date.now()) : 0;
}

export function subscribeOwnerConfirm(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
