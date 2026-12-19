import { describe, expect, it } from 'vitest';
import { resetIsPending, runPendingDemoReset, wipeBrowserData, type ResetEnv } from './reset.js';

function fakeEnv(opts: { lockedUntilAttempt?: number } = {}) {
  const ls = new Map<string, string>([
    ['a', '1'],
    ['dawa-demo-reset', '1'],
  ]);
  const files = new Set(['dawa-ledger.sqlite3', '.opfs-sahpool', 'other']);
  const idb = new Set(['x', 'y']);
  let attempts = 0;
  const env: ResetEnv = {
    localStorage: {
      getItem: (k) => ls.get(k) ?? null,
      setItem: (k, v) => void ls.set(k, v),
      removeItem: (k) => void ls.delete(k),
      clear: () => ls.clear(),
    },
    sessionStorage: { clear: () => undefined },
    opfsRoot: () =>
      Promise.resolve({
        entries: async function* () {
          for (const f of [...files]) yield [f, {}] as [string, unknown];
        },
        removeEntry: (name) => {
          attempts++;
          if (name === '.opfs-sahpool' && attempts <= (opts.lockedUntilAttempt ?? 0)) {
            return Promise.reject(new Error('NoModificationAllowedError'));
          }
          files.delete(name);
          return Promise.resolve();
        },
      }),
    idbNames: () => Promise.resolve([...idb]),
    idbDelete: (n) => {
      idb.delete(n);
      return Promise.resolve();
    },
    sleep: () => Promise.resolve(),
  };
  return { env, ls, files, idb };
}

describe('demo reset', () => {
  it('does nothing unless a reset was asked for', async () => {
    const { env, ls, files } = fakeEnv();
    ls.delete('dawa-demo-reset');
    expect(resetIsPending(env)).toBe(false);
    await runPendingDemoReset(env);
    expect(files.size).toBe(3);
    expect(ls.get('a')).toBe('1');
  });

  it('erases the private files, IndexedDB and local storage, and the note with them', async () => {
    const { env, ls, files, idb } = fakeEnv();
    await runPendingDemoReset(env);
    expect(files.size).toBe(0);
    expect(idb.size).toBe(0);
    expect(ls.size).toBe(0);
  });

  it('preserves the service worker cache metadata and deletes the pharmacy databases', async () => {
    const { env, idb } = fakeEnv();
    idb.add('workbox-expiration');
    await expect(wipeBrowserData(env)).resolves.toEqual([]);
    expect(idb).toEqual(new Set(['workbox-expiration']));
  });

  it('retries a file that is still locked by the old page, then succeeds', async () => {
    const { env, files } = fakeEnv({ lockedUntilAttempt: 4 });
    const stuck = await wipeBrowserData(env);
    expect(stuck).toEqual([]);
    expect(files.size).toBe(0);
  });

  it('keeps the note when something could not be removed, so the next start tries again', async () => {
    const { env, ls } = fakeEnv({ lockedUntilAttempt: 1000 });
    await runPendingDemoReset(env);
    expect(ls.get('dawa-demo-reset')).toBe('1');
  });

  it('is all or nothing: a stuck file leaves IndexedDB and local storage untouched', async () => {
    const { env, ls, idb } = fakeEnv({ lockedUntilAttempt: 1000 });
    const stuck = await wipeBrowserData(env);
    expect(stuck).toEqual(['.opfs-sahpool']);
    expect(idb.size).toBe(2);
    expect(ls.get('a')).toBe('1');
    expect(ls.get('dawa-demo-reset')).toBe('1');
  });

  it("removes the keys in the computer's credential store first, keeping those asked for", async () => {
    const { env, ls, idb } = fakeEnv();
    const asked: (readonly string[])[] = [];
    env.clearSecrets = (keep) => {
      asked.push(keep);
      return Promise.resolve([]);
    };
    await expect(
      wipeBrowserData(env, {
        keepFile: 'none',
        clearLocalStorage: () => ls.clear(),
        keepSecrets: ['dawa.device.key.v1'],
      }),
    ).resolves.toEqual([]);
    expect(asked).toEqual([['dawa.device.key.v1']]);
    expect(idb.size).toBe(0);
    expect(ls.size).toBe(0);
  });

  it('a key that could not be removed leaves IndexedDB and local storage untouched', async () => {
    const { env, ls, idb } = fakeEnv();
    env.clearSecrets = () => Promise.resolve(['dawa.sync.v1']);
    await runPendingDemoReset(env);
    expect(idb.size).toBe(2);
    expect(ls.get('a')).toBe('1');
    expect(ls.get('dawa-demo-reset')).toBe('1');
  });
});
