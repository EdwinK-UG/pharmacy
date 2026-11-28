import type { CommandContext, SignInUser } from '@dawa/core';

/**
 * The person at the till, readable from plain async code (ledger writes, print jobs) as well as
 * from React. `AuthProvider` keeps it in step with the sign-in state. While the till is locked or
 * nobody is signed in there is NO current user, so a stray key press or a late timer cannot post a
 * sale under someone's name: `requireUser()` throws instead.
 */
let current: SignInUser | null = null;
const listeners = new Set<() => void>();

export function setCurrentUser(user: SignInUser | null): void {
  current = user;
  for (const l of [...listeners]) l();
}

/** For React's `useSyncExternalStore`: services that live above the sign-in need the user id. */
export function subscribeCurrentUser(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCurrentUser(): SignInUser | null {
  return current;
}

export class NotSignedInError extends Error {
  constructor() {
    super('The till is locked. Sign in with your PIN to continue.');
    this.name = 'NotSignedInError';
  }
}

export function requireUser(): SignInUser {
  if (!current) throw new NotSignedInError();
  return current;
}

/** The id to put on ops written by this till. */
export function actorId(): string {
  return requireUser().id;
}

/** Test seeding runs before anybody exists, and then as whoever is signed in. */
export function actorIdOr(fallback: string): string {
  return current?.id ?? fallback;
}

/** A command context for the signed-in user (optionally with an approver). */
export function sessionContext(
  deviceId: string,
  extra: Partial<CommandContext> = {},
): CommandContext {
  return {
    tenantId: 'ten-local',
    branchId: 'br-main',
    deviceId,
    actorUserId: actorId(),
    ...extra,
  };
}
