import { describe, expect, it, vi } from 'vitest';
import { wipeBrowserData, type ResetEnv } from '../demo/reset.js';
import {
  FRESH_START_KEY,
  WIPE_DECLINED,
  confirmWipeNatively,
  confirmsFreshStart,
  forgetNativeWipeConfirm,
  freshStartPending,
  requestFreshStart,
  runPendingFreshStart,
  type FreshStartEnv,
  type NativeInvoke,
} from './fresh-start.js';

/** Everything a removed device keeps in the browser, by the keys the app uses. */
const DEVICE_KEYS = [
  'dawa.device.key.v1', // the device key pair (licence/device.ts)
  'dawa.deviceId', // the device id (db/client.ts)
  'dawa.sync.v1', // the sync key (sync/sync-key.ts)
  'dawa.sync.joining.v1',
  'dawa.sync.removed', // the removed mark (sync/remove-device.ts)
  'dawa.lan.pending', // local network hub records (sync/lan/lan-link.ts)
  'dawa.lan.hubOn',
  'dawa.backup.keyset.v1',
];

function fakeBrowser(opts: { heldUntil?: number } = {}) {
  const ls = new Map<string, string>(DEVICE_KEYS.map((k) => [k, 'x']));
  // The ledger (with the licence copy and sync_local in it) and SQLite's pool in OPFS.
  const files = new Set(['dawa-ledger.sqlite3', '.opfs-sahpool']);
  const idb = new Set(['dawa-pos-search', 'dawatill-phone-count']);
  let session = 1;
  let tries = 0;
  const resetEnv: ResetEnv = {
    localStorage: {
      getItem: (k) => ls.get(k) ?? null,
      setItem: (k, v) => void ls.set(k, v),
      removeItem: (k) => void ls.delete(k),
      clear: () => ls.clear(),
    },
    sessionStorage: { clear: () => void (session = 0) },
    opfsRoot: () =>
      Promise.resolve({
        entries: async function* () {
          for (const f of [...files]) yield [f, {}] as [string, unknown];
        },
        removeEntry: (name) => {
          if (name === '.opfs-sahpool' && ++tries <= (opts.heldUntil ?? 0)) {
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
  return { ls, files, idb, resetEnv, session: () => session };
}

function envOf(b: ReturnType<typeof fakeBrowser>, invoke: NativeInvoke | null = null) {
  const env: FreshStartEnv = {
    localStorage: b.resetEnv.localStorage,
    invoke,
    wipeBrowser: () => wipeBrowserData(b.resetEnv),
  };
  return env;
}

describe('set up as a new device', () => {
  it('needs the typed word', () => {
    expect(confirmsFreshStart('RESET')).toBe(true);
    expect(confirmsFreshStart(' reset ')).toBe(true);
    expect(confirmsFreshStart('')).toBe(false);
    expect(confirmsFreshStart('RESE')).toBe(false);
    expect(confirmsFreshStart('RESET NOW')).toBe(false);
  });

  it('does nothing unless it was asked for', async () => {
    const b = fakeBrowser();
    const invoke = vi.fn<NativeInvoke>();
    expect(await runPendingFreshStart(envOf(b, invoke))).toEqual({ result: 'none', stuck: [] });
    expect(invoke).not.toHaveBeenCalled();
    expect(b.files.size).toBe(2);
    expect(b.ls.size).toBe(DEVICE_KEYS.length);
  });

  it('wipes every key, the ledger, IndexedDB and the note itself (browser)', async () => {
    const b = fakeBrowser();
    requestFreshStart(b.resetEnv);
    expect(freshStartPending(b.resetEnv)).toBe(true);
    expect(await runPendingFreshStart(envOf(b))).toEqual({ result: 'done', stuck: [] });
    for (const k of [...DEVICE_KEYS, FRESH_START_KEY]) expect(b.ls.has(k), k).toBe(false);
    expect(b.ls.size).toBe(0);
    expect(b.files.size).toBe(0);
    expect(b.idb.size).toBe(0);
    expect(b.session()).toBe(0);
    expect(freshStartPending(b.resetEnv)).toBe(false);
  });

  it('a file still held leaves everything else as it was, and the next start finishes', async () => {
    const b = fakeBrowser({ heldUntil: 12 });
    requestFreshStart(b.resetEnv);
    const first = await runPendingFreshStart(envOf(b));
    expect(first).toEqual({ result: 'stuck', stuck: ['.opfs-sahpool'] });
    // Not half-joined: the old key, id and removed mark are all still there, with the note.
    for (const k of [...DEVICE_KEYS, FRESH_START_KEY]) expect(b.ls.has(k), k).toBe(true);
    expect(b.idb.size).toBe(2);
    expect(freshStartPending(b.resetEnv)).toBe(true);
    // Next start: the file was let go.
    expect(await runPendingFreshStart(envOf(b))).toEqual({ result: 'done', stuck: [] });
    expect(b.ls.size).toBe(0);
    expect(b.files.size).toBe(0);
  });

  it('a start cut off part-way (crash) keeps the note, and the next start resumes', async () => {
    const b = fakeBrowser();
    requestFreshStart(b.resetEnv);
    const crashing = envOf(b);
    crashing.wipeBrowser = async () => {
      b.files.delete('dawa-ledger.sqlite3');
      throw new Error('power cut');
    };
    await expect(runPendingFreshStart(crashing)).rejects.toThrow('power cut');
    expect(freshStartPending(b.resetEnv)).toBe(true);
    expect(b.ls.get('dawa.device.key.v1')).toBe('x');
    expect(await runPendingFreshStart(envOf(b))).toEqual({ result: 'done', stuck: [] });
    expect(b.ls.size).toBe(0);
    expect(b.files.size).toBe(0);
  });

  it('desktop: a no in the computer’s own window erases nothing and drops the request', async () => {
    const b = fakeBrowser();
    requestFreshStart(b.resetEnv);
    const invoke = vi.fn<NativeInvoke>(() => Promise.reject(new Error(WIPE_DECLINED)));
    expect(await runPendingFreshStart(envOf(b, invoke))).toEqual({ result: 'none', stuck: [] });
    expect(freshStartPending(b.resetEnv)).toBe(false);
    for (const k of DEVICE_KEYS) expect(b.ls.has(k), k).toBe(true);
    expect(b.files.size).toBe(2);
    expect(b.idb.size).toBe(2);
  });

  it('asks the computer’s own window on the desktop, and only the page in a browser', async () => {
    expect(await confirmWipeNatively(null, 'fresh_start')).toBe(true);
    const yes = vi.fn<NativeInvoke>(() => Promise.resolve(true));
    expect(await confirmWipeNatively(yes, 'start_over')).toBe(true);
    expect(yes).toHaveBeenCalledWith('confirm_device_wipe', { reason: 'start_over' });
    const no = vi.fn<NativeInvoke>(() => Promise.resolve(false));
    expect(await confirmWipeNatively(no, 'fresh_start')).toBe(false);
    const odd = vi.fn<NativeInvoke>(() => Promise.resolve('yes'));
    expect(await confirmWipeNatively(odd, 'fresh_start')).toBe(false);
  });

  it('desktop: drops the yes when the step after it did not go through', async () => {
    await expect(forgetNativeWipeConfirm(null)).resolves.toBeUndefined();
    const shell = vi.fn<NativeInvoke>(() => Promise.resolve(null));
    await forgetNativeWipeConfirm(shell);
    expect(shell).toHaveBeenCalledWith('forget_device_wipe_confirm');
    // An older shell without the command: nothing is shown, the yes runs out by itself.
    const old = vi.fn<NativeInvoke>(() => Promise.reject(new Error('unknown command')));
    await expect(forgetNativeWipeConfirm(old)).resolves.toBeUndefined();
  });

  it('desktop: wipes the native files first, then the browser side', async () => {
    const b = fakeBrowser();
    const order: string[] = [];
    const invoke = vi.fn<NativeInvoke>((cmd) => {
      order.push(cmd);
      expect(b.ls.size).toBeGreaterThan(0);
      return Promise.resolve([]);
    });
    requestFreshStart(b.resetEnv);
    const env = envOf(b, invoke);
    const browser = env.wipeBrowser;
    env.wipeBrowser = () => {
      order.push('browser');
      return browser();
    };
    expect(await runPendingFreshStart(env)).toEqual({ result: 'done', stuck: [] });
    expect(order).toEqual(['device_wipe', 'browser']);
    expect(b.ls.size).toBe(0);
  });

  it('desktop: a native file left, or a failed call, touches nothing else; the next start resumes', async () => {
    for (const fail of [
      () => Promise.resolve(['lan-hub.sqlite: in use']),
      () => Promise.reject(new Error('no app_data_dir')),
      () => Promise.resolve(null),
    ]) {
      const b = fakeBrowser();
      requestFreshStart(b.resetEnv);
      const out = await runPendingFreshStart(envOf(b, fail));
      expect(out.result).toBe('stuck');
      expect(out.stuck.length).toBeGreaterThan(0);
      for (const k of [...DEVICE_KEYS, FRESH_START_KEY]) expect(b.ls.has(k), k).toBe(true);
      expect(b.files.size).toBe(2);
      expect(b.idb.size).toBe(2);
      const ok = vi.fn<NativeInvoke>(() => Promise.resolve([]));
      expect(await runPendingFreshStart(envOf(b, ok))).toEqual({ result: 'done', stuck: [] });
      expect(ok).toHaveBeenCalledWith('device_wipe');
      expect(b.ls.size).toBe(0);
    }
  });
});
