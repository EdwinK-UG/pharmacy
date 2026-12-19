/**
 * Rate limit for failed PIN and password attempts (PLAN §13). Device-local state: it lives in the
 * database's device-only table (`DbAttemptStore`, or any `AttemptStore`), never in the ledger. It
 * holds no business data and must not sync (Q35 precedent for per-device state).
 *
 * After `freeAttempts` consecutive wrong tries for one user, that user is locked out for
 * `baseLockMs`, doubling with each further wrong try up to `maxLockMs`. A right PIN clears the
 * count. The key is the user being signed in to or approving as, so a counter PC cannot be used to
 * guess one person's PIN faster by switching screens.
 */

export interface AttemptState {
  failures: number;
  /**
   * How much of the lockout is still to run, in milliseconds. It counts down by the time the app
   * has been running (a monotonic clock), never by the wall clock, so moving the computer's clock
   * either way does not shorten it.
   */
  lockRemainingMs: number;
}

type Awaitable<T> = T | Promise<T>;

export interface AttemptStore {
  get(key: string): Awaitable<AttemptState | null>;
  set(key: string, state: AttemptState | null): Awaitable<void>;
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

/** A clock that only moves forward while the app runs (not the computer's date and time). */
export function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export class AttemptLimiter {
  /** When each key's lock was last counted down, by `clock` (this page's life only). */
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly store: AttemptStore,
    private readonly clock: () => number = monotonicNow,
    private readonly policy: AttemptPolicy = DEFAULT_ATTEMPT_POLICY,
  ) {}

  async check(key: string): Promise<AttemptCheck> {
    return this.verdict(await this.current(key));
  }

  async recordFailure(key: string): Promise<AttemptCheck> {
    const prev = (await this.current(key)) ?? { failures: 0, lockRemainingMs: 0 };
    const failures = prev.failures + 1;
    let lockRemainingMs = 0;
    if (failures >= this.policy.freeAttempts) {
      const doublings = failures - this.policy.freeAttempts;
      lockRemainingMs = Math.min(
        this.policy.baseLockMs * 2 ** Math.min(doublings, 20),
        this.policy.maxLockMs,
      );
    }
    const next: AttemptState = { failures, lockRemainingMs };
    await this.store.set(key, next);
    this.seen.set(key, this.clock());
    return this.verdict(next);
  }

  async recordSuccess(key: string): Promise<void> {
    this.seen.delete(key);
    await this.store.set(key, null);
  }

  private verdict(state: AttemptState | null): AttemptCheck {
    if (!state) return { allowed: true, retryAfterMs: 0, attemptsLeft: this.policy.freeAttempts };
    if (state.lockRemainingMs > 0) {
      return { allowed: false, retryAfterMs: state.lockRemainingMs, attemptsLeft: 0 };
    }
    return {
      allowed: true,
      retryAfterMs: 0,
      attemptsLeft: Math.max(0, this.policy.freeAttempts - state.failures),
    };
  }

  /**
   * The stored state with the lock counted down by the running time since it was last looked at.
   * Time while the app was closed is not counted, and a clock that goes back counts as no time.
   */
  private async current(key: string): Promise<AttemptState | null> {
    const found = await this.store.get(key);
    const now = this.clock();
    const last = this.seen.get(key);
    this.seen.set(key, now);
    if (!found || found.lockRemainingMs <= 0 || last === undefined) return found;
    const elapsed = Math.max(0, now - last);
    if (elapsed === 0) return found;
    const next: AttemptState = {
      failures: found.failures,
      lockRemainingMs: Math.max(0, found.lockRemainingMs - elapsed),
    };
    await this.store.set(key, next);
    return next;
  }
}
