/**
 * Rate limit for failed PIN and password attempts (PLAN §13). Device-local state: it lives in the
 * browser's storage (or any `AttemptStore`), never in the ledger. It holds no business data and
 * must not sync (Q35 precedent for per-device state).
 *
 * After `freeAttempts` consecutive wrong tries for one user, that user is locked out for
 * `baseLockMs`, doubling with each further wrong try up to `maxLockMs`. A right PIN clears the
 * count. The key is the user being signed in to or approving as, so a counter PC cannot be used to
 * guess one person's PIN faster by switching screens.
 */

export interface AttemptState {
  failures: number;
  lockedUntilMs: number;
}

export interface AttemptStore {
  get(key: string): AttemptState | null;
  set(key: string, state: AttemptState | null): void;
}

export interface AttemptPolicy {
  freeAttempts: number;
  baseLockMs: number;
  maxLockMs: number;
}

export const DEFAULT_ATTEMPT_POLICY: AttemptPolicy = {
  freeAttempts: 5,
  baseLockMs: 30_000,
  maxLockMs: 15 * 60_000,
};

export class MemoryAttemptStore implements AttemptStore {
  private readonly map = new Map<string, AttemptState>();
  get(key: string): AttemptState | null {
    return this.map.get(key) ?? null;
  }
  set(key: string, state: AttemptState | null): void {
    if (state === null) this.map.delete(key);
    else this.map.set(key, state);
  }
}

export interface AttemptCheck {
  allowed: boolean;
  /** Milliseconds until another try is allowed (0 when allowed). */
  retryAfterMs: number;
  /** Wrong tries left before the next lockout starts. */
  attemptsLeft: number;
}

export class AttemptLimiter {
  constructor(
    private readonly store: AttemptStore,
    private readonly now: () => number = () => Date.now(),
    private readonly policy: AttemptPolicy = DEFAULT_ATTEMPT_POLICY,
  ) {}

  check(key: string): AttemptCheck {
    const state = this.store.get(key);
    if (!state) return { allowed: true, retryAfterMs: 0, attemptsLeft: this.policy.freeAttempts };
    const wait = state.lockedUntilMs - this.now();
    if (wait > 0) return { allowed: false, retryAfterMs: wait, attemptsLeft: 0 };
    return {
      allowed: true,
      retryAfterMs: 0,
      attemptsLeft: Math.max(0, this.policy.freeAttempts - state.failures),
    };
  }

  recordFailure(key: string): AttemptCheck {
    const prev = this.store.get(key) ?? { failures: 0, lockedUntilMs: 0 };
    const failures = prev.failures + 1;
    let lockedUntilMs = 0;
    if (failures >= this.policy.freeAttempts) {
      const doublings = failures - this.policy.freeAttempts;
      const lockMs = Math.min(
        this.policy.baseLockMs * 2 ** Math.min(doublings, 20),
        this.policy.maxLockMs,
      );
      lockedUntilMs = this.now() + lockMs;
    }
    this.store.set(key, { failures, lockedUntilMs });
    return this.check(key);
  }

  recordSuccess(key: string): void {
    this.store.set(key, null);
  }
}
