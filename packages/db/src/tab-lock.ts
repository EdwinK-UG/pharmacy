export class SingleTabLockError extends Error {
  constructor(
    message = 'DawaTill is already open in another browser tab. Close the other tab before continuing.',
  ) {
    super(message);
    this.name = 'SingleTabLockError';
  }
}

export interface TabLockHandle {
  readonly lockName: string;
  release(): void;
}

interface LockManagerLike {
  request<T>(
    name: string,
    options: { ifAvailable?: boolean; mode?: 'exclusive' | 'shared' },
    callback: (lock: unknown | null) => Promise<T> | T,
  ): Promise<T>;
}

/**
 * Acquires an exclusive Web Lock so only one browser tab can open the OPFS SAH-pool
 * SQLite database at a time (ADR-002). Returns null if Web Locks API is unavailable.
 */
export async function acquireSingleTabLock(
  lockName = 'dawa-opfs-db-lock',
  locksApi?: LockManagerLike,
): Promise<TabLockHandle | null> {
  const manager =
    locksApi ??
    (typeof navigator !== 'undefined'
      ? (navigator as unknown as { locks?: LockManagerLike }).locks
      : undefined);

  if (!manager || typeof manager.request !== 'function') {
    return null;
  }

  return new Promise<TabLockHandle>((resolve, reject) => {
    void manager
      .request(lockName, { mode: 'exclusive', ifAvailable: true }, (lock) => {
        if (!lock) {
          reject(new SingleTabLockError());
          return Promise.resolve();
        }
        return new Promise<void>((releaseLock) => {
          resolve({
            lockName,
            release() {
              releaseLock();
            },
          });
        });
      })
      .catch((err: unknown) => {
        reject(err instanceof Error ? err : new Error(String(err)));
      });
  });
}
