/**
 * The owner's password, typed again for the owner's own screens (backups, the licence and data
 * export, devices, start over, move in, owner settings). Typing it once covers those screens for
 * a while; a sign-in, a lock or a switch of user starts over, so a PIN alone never opens them.
 * Kept in memory only: a reload asks again.
 */

/** How long one confirmation lasts. */
export const OWNER_CONFIRM_MS = 15 * 60_000;

let confirmed: { userId: string; untilMs: number } | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

/** The password was typed by `userId` just now. */
export function markOwnerConfirmed(userId: string, nowMs = Date.now()): void {
  confirmed = { userId, untilMs: nowMs + OWNER_CONFIRM_MS };
  notify();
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

export function subscribeOwnerConfirm(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
