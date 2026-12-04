/* eslint-disable @typescript-eslint/no-non-null-assertion -- the tests check the spool is not null first */
import { afterEach, describe, expect, it } from 'vitest';
import {
  COMPACTION_LOCK,
  CompactionRunningError,
  SpoolFullError,
  memoryPartSpool,
  opfsOrMemorySpool,
  opfsPartSpool,
  singleFlight,
  sweepOpfsSpool,
} from './spool.js';

type Dir = { dirs: Map<string, Dir>; files: Map<string, Uint8Array> };

/** A made-up OPFS: folders and files in maps; each writable is separate; quota can run out. */
function fakeOpfs(opts: { quota?: number } = {}) {
  const mk = (): Dir => ({ dirs: new Map(), files: new Map() });
  const root = mk();
  let used = 0;
  const aborted: string[] = [];
  const handle = (d: Dir): unknown => ({
    getDirectoryHandle: (name: string, o?: { create?: boolean }) => {
      let sub = d.dirs.get(name);
      if (!sub && o?.create) d.dirs.set(name, (sub = mk()));
      return sub ? Promise.resolve(handle(sub)) : Promise.reject(new Error('NotFoundError'));
    },
    getFileHandle: (name: string, o?: { create?: boolean }) => {
      if (!d.files.has(name) && !o?.create) return Promise.reject(new Error('NotFoundError'));
      return Promise.resolve({
        getFile: () => {
          const b = d.files.get(name) ?? new Uint8Array(0);
          return Promise.resolve({ arrayBuffer: () => Promise.resolve(b.slice().buffer) });
        },
        createWritable: () => {
          let buf: Uint8Array | null = null;
          return Promise.resolve({
            write: (x: Uint8Array) => {
              if (opts.quota !== undefined && used + x.length > opts.quota) {
                const e = new Error('The quota has been exceeded.');
                e.name = 'QuotaExceededError';
                return Promise.reject(e);
              }
              buf = x.slice();
              return Promise.resolve();
            },
            close: () => {
              if (buf) {
                d.files.set(name, buf);
                used += buf.length;
              }
              return Promise.resolve();
            },
            abort: () => {
              aborted.push(name);
              return Promise.resolve();
            },
          });
        },
      });
    },
    removeEntry: (name: string) => {
      if (!d.dirs.delete(name) && !d.files.delete(name)) {
        return Promise.reject(new Error('NotFoundError'));
      }
      return Promise.resolve();
    },
  });
  return { root, aborted, getDirectory: () => Promise.resolve(handle(root)) };
}

const had = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
function useNavigator(value: unknown) {
  Object.defineProperty(globalThis, 'navigator', { value, configurable: true });
}
afterEach(() => {
  if (had) Object.defineProperty(globalThis, 'navigator', had);
  else delete (globalThis as { navigator?: unknown }).navigator;
});

describe('part spools', () => {
  it('memory: round-trips parts and clears them', async () => {
    const s = memoryPartSpool();
    await s.put(0, new Uint8Array([1, 2]));
    await s.put(1, new Uint8Array([3]));
    expect(await s.get(1)).toEqual(new Uint8Array([3]));
    await s.clear();
    await expect(s.get(0)).rejects.toThrow('missing');
  });

  it('OPFS: one folder per run; clear removes only that run', async () => {
    const opfs = fakeOpfs();
    useNavigator({ storage: { getDirectory: opfs.getDirectory } });
    const s = (await opfsPartSpool())!;
    await s.put(0, new Uint8Array([9, 8, 7]));
    await s.put(1, new Uint8Array([6]));
    const top = opfs.root.dirs.get(COMPACTION_LOCK)!;
    const runs = [...top.dirs.keys()];
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatch(/^run-[0-9a-f]{16}$/);
    expect([...top.dirs.get(runs[0]!)!.files.keys()]).toEqual(['part-000000', 'part-000001']);
    expect(await s.get(0)).toEqual(new Uint8Array([9, 8, 7]));
    // Something else in the folder (it should not be there; clear leaves it to the sweep).
    top.dirs.set('run-other', { dirs: new Map(), files: new Map() });
    await s.clear();
    expect([...top.dirs.keys()]).toEqual(['run-other']);
  });

  it('OPFS: what a crashed run left is swept at start and before a new run', async () => {
    const opfs = fakeOpfs();
    useNavigator({ storage: { getDirectory: opfs.getDirectory } });
    // A run that never finished (the app was closed): 3 parts left behind.
    const crashed = (await opfsPartSpool())!;
    for (let i = 0; i < 3; i++) await crashed.put(i, new Uint8Array(10));
    expect(opfs.root.dirs.has(COMPACTION_LOCK)).toBe(true);
    expect(await sweepOpfsSpool()).toBe(true);
    expect(opfs.root.dirs.has(COMPACTION_LOCK)).toBe(false);
    // Left again; this time the next run's spool removes it before it starts.
    const again = (await opfsPartSpool())!;
    await again.put(0, new Uint8Array(10));
    const next = (await opfsPartSpool())!;
    await next.put(0, new Uint8Array(1));
    expect(opfs.root.dirs.get(COMPACTION_LOCK)!.dirs.size).toBe(1);
    // While a compaction runs (holds the lock), the start-up sweep leaves its parts alone.
    let swept: boolean | null = null;
    await singleFlight(COMPACTION_LOCK, async () => {
      swept = await sweepOpfsSpool();
    });
    expect(swept).toBe(false);
    expect(opfs.root.dirs.get(COMPACTION_LOCK)!.dirs.size).toBe(1);
  });

  it('OPFS: a full disk aborts the write and says so plainly', async () => {
    const opfs = fakeOpfs({ quota: 15 });
    useNavigator({ storage: { getDirectory: opfs.getDirectory } });
    const s = (await opfsPartSpool())!;
    await s.put(0, new Uint8Array(10));
    const err = await s.put(1, new Uint8Array(10)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SpoolFullError);
    expect((err as SpoolFullError).ownerMessage).toMatch(/not enough free space/);
    expect(opfs.aborted).toEqual(['part-000001']);
  });

  it('falls back to memory where there is no OPFS', async () => {
    useNavigator({});
    expect(await opfsPartSpool()).toBeNull();
    const s = await opfsOrMemorySpool();
    await s.put(0, new Uint8Array([1]));
    expect(await s.get(0)).toEqual(new Uint8Array([1]));
    expect(await sweepOpfsSpool()).toBe(true);
  });
});

describe('one compaction at a time per device', () => {
  it('a second run while one is going is refused at once (in-process)', async () => {
    useNavigator({});
    let release!: () => void;
    const first = singleFlight('x', () => new Promise<string>((r) => (release = () => r('done'))));
    await expect(singleFlight('x', () => Promise.resolve('no'))).rejects.toBeInstanceOf(
      CompactionRunningError,
    );
    release();
    await expect(first).resolves.toBe('done');
    await expect(singleFlight('x', () => Promise.resolve('next'))).resolves.toBe('next');
  });

  it('uses Web Locks across tabs where there are some', async () => {
    const held = new Set<string>();
    useNavigator({
      locks: {
        request: async (
          name: string,
          _o: unknown,
          fn: (lock: unknown) => Promise<unknown>,
        ): Promise<unknown> => {
          if (held.has(name)) return fn(null);
          held.add(name);
          try {
            return await fn({ name });
          } finally {
            held.delete(name);
          }
        },
      },
    });
    held.add(COMPACTION_LOCK); // another tab holds it
    await expect(singleFlight(COMPACTION_LOCK, () => Promise.resolve(1))).rejects.toBeInstanceOf(
      CompactionRunningError,
    );
    held.delete(COMPACTION_LOCK);
    await expect(singleFlight(COMPACTION_LOCK, () => Promise.resolve(2))).resolves.toBe(2);
  });
});
