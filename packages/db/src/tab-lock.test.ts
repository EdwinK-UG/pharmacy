import { describe, expect, it } from 'vitest';
import { acquireSingleTabLock, SingleTabLockError } from './tab-lock.js';

function createMockLockManager() {
  const held = new Set<string>();
  return {
    request<T>(
      name: string,
      options: { ifAvailable?: boolean; mode?: 'exclusive' | 'shared' },
      callback: (lock: unknown | null) => Promise<T> | T,
    ): Promise<T> {
      if (held.has(name)) {
        if (options.ifAvailable) {
          return Promise.resolve(callback(null));
        }
        throw new Error('unexpected blocking lock in mock');
      }
      held.add(name);
      return Promise.resolve(callback({ name })).finally(() => {
        held.delete(name);
      });
    },
  };
}

describe('@dawa/db SingleTabLock (navigator.locks guard)', () => {
  it('acquires exclusive lock, rejects second tab, and allows re-acquire after release', async () => {
    const locks = createMockLockManager();

    const first = await acquireSingleTabLock('dawa-opfs-db-lock', locks);
    expect(first).not.toBeNull();

    // Second tab must be rejected immediately with SingleTabLockError
    await expect(acquireSingleTabLock('dawa-opfs-db-lock', locks)).rejects.toThrow(
      SingleTabLockError,
    );

    // Releasing first tab allows a new tab to acquire
    first?.release();
    await Promise.resolve();
    const second = await acquireSingleTabLock('dawa-opfs-db-lock', locks);
    expect(second).not.toBeNull();
    second?.release();
  });
});
