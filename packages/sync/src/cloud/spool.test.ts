/* eslint-disable @typescript-eslint/no-non-null-assertion -- the test checks the spool is not null first */
import { describe, expect, it } from 'vitest';
import { memoryPartSpool, opfsPartSpool } from './spool.js';

/** A made-up OPFS: folders and files in maps. */
function fakeOpfs() {
  type Dir = { dirs: Map<string, Dir>; files: Map<string, Uint8Array> };
  const mk = (): Dir => ({ dirs: new Map(), files: new Map() });
  const root = mk();
  const handle = (d: Dir): unknown => ({
    getDirectoryHandle: (name: string, o?: { create?: boolean }) => {
      let sub = d.dirs.get(name);
      if (!sub && o?.create) d.dirs.set(name, (sub = mk()));
      return sub ? Promise.resolve(handle(sub)) : Promise.reject(new Error('NotFound'));
    },
    getFileHandle: (name: string, o?: { create?: boolean }) => {
      if (!d.files.has(name) && !o?.create) return Promise.reject(new Error('NotFound'));
      return Promise.resolve({
        getFile: () => {
          const b = d.files.get(name) ?? new Uint8Array(0);
          return Promise.resolve({ arrayBuffer: () => Promise.resolve(b.slice().buffer) });
        },
        createWritable: () => {
          let buf = new Uint8Array(0);
          return Promise.resolve({
            write: (x: Uint8Array) => {
              buf = x.slice();
              return Promise.resolve();
            },
            close: () => {
              d.files.set(name, buf);
              return Promise.resolve();
            },
          });
        },
      });
    },
    removeEntry: (name: string) => {
      d.dirs.delete(name);
      return Promise.resolve();
    },
  });
  return { root, getDirectory: () => Promise.resolve(handle(root)) };
}

describe('part spools', () => {
  it('memory: round-trips parts and clears them', async () => {
    const s = memoryPartSpool();
    await s.put(0, new Uint8Array([1, 2]));
    await s.put(1, new Uint8Array([3]));
    expect(await s.get(1)).toEqual(new Uint8Array([3]));
    await s.clear();
    await expect(s.get(0)).rejects.toThrow('missing');
  });

  it('OPFS: writes each part to a file under one folder, removed by clear; null without OPFS', async () => {
    const g = globalThis as { navigator?: unknown };
    const had = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const opfs = fakeOpfs();
    Object.defineProperty(globalThis, 'navigator', {
      value: { storage: { getDirectory: opfs.getDirectory } },
      configurable: true,
    });
    try {
      const s = await opfsPartSpool('test-spool');
      expect(s).not.toBeNull();
      await s!.put(0, new Uint8Array([9, 8, 7]));
      expect(opfs.root.dirs.get('test-spool')?.files.has('part-000000')).toBe(true);
      expect(await s!.get(0)).toEqual(new Uint8Array([9, 8, 7]));
      await s!.clear();
      expect(opfs.root.dirs.has('test-spool')).toBe(false);
      Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
      expect(await opfsPartSpool()).toBeNull();
    } finally {
      if (had) Object.defineProperty(globalThis, 'navigator', had);
      else delete g.navigator;
    }
  });
});
