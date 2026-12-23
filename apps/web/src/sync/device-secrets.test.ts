import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearDeviceSecrets,
  flushDeviceSecrets,
  getSecret,
  IN_STORE_MARK,
  LEFTOVER_KEY,
  loadDeviceSecrets,
  REMOVED_MARK,
  removeSecret,
  resetDeviceSecretsForTest,
  secretsInCredentialStore,
  setSecret,
  savePhoneReset,
} from './device-secrets.js';
import { keepPhoneJoin, readPhoneCode } from './phone-join.js';
import { joinUrl, pendingJoin, setPendingJoin } from './sync-key.js';
import type { NativeInvoke } from './fresh-start.js';

const DEVICE = 'dawa.device.key.v1';
const SYNC = 'dawa.sync.v1';
const KEYSET = 'dawa.backup.keyset.v1';
const DRIVE = 'dawa.backup.drive.link.v1';

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    m,
    store: {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    },
  };
}

/** A desktop shell with a credential store; `fail` makes a command refuse. */
function shell(
  fail: { read?: string; write?: boolean; delete?: boolean; unreadable?: string[] } = {},
) {
  const kept = new Map<string, string>();
  const calls: string[] = [];
  const invoke: NativeInvoke = (cmd, args) => {
    calls.push(cmd);
    const name = String(args?.name ?? '');
    if (cmd === 'secrets_read_all') {
      if (fail.read) return Promise.reject(new Error(fail.read));
      const unread = (fail.unreadable ?? []).filter((n) => kept.has(n));
      return Promise.resolve({
        values: Object.fromEntries([...kept].filter(([n]) => !unread.includes(n))),
        unread,
        problems: unread.map((n) => `${n}: could not be read`),
      });
    }
    if (cmd === 'secrets_write') {
      if (fail.write) return Promise.reject(new Error('refused'));
      kept.set(name, String(args?.value));
      return Promise.resolve(null);
    }
    if (cmd === 'secrets_delete') {
      if (fail.delete) return Promise.reject(new Error('refused'));
      kept.delete(name);
      return Promise.resolve(null);
    }
    return Promise.reject(new Error(`unknown command ${cmd}`));
  };
  return { kept, calls, invoke, fail };
}

let ls: ReturnType<typeof memoryStorage>;
beforeEach(() => {
  resetDeviceSecretsForTest();
  ls = memoryStorage();
  (globalThis as { window?: unknown }).window = { localStorage: ls.store };
});
afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe('device keys kept in the credential store (desktop)', () => {
  it('in a browser they stay in local storage', async () => {
    expect(await loadDeviceSecrets(null)).toBe('ok');
    setSecret(SYNC, 's1');
    expect(ls.m.get(SYNC)).toBe('s1');
    expect(getSecret(SYNC)).toBe('s1');
    removeSecret(SYNC);
    expect(getSecret(SYNC)).toBeNull();
    expect(secretsInCredentialStore()).toBe(false);
  });

  it('moves the keys over at the first start, and they leave local storage', async () => {
    const s = shell();
    ls.m.set(DEVICE, 'dk');
    ls.m.set(KEYSET, 'ks');
    ls.m.set('dawa.deviceId', 'dev-1');
    expect(await loadDeviceSecrets(s.invoke)).toBe('ok');
    expect(Object.fromEntries(s.kept)).toEqual({ [DEVICE]: 'dk', [KEYSET]: 'ks' });
    expect(ls.m.has(DEVICE)).toBe(false);
    expect(ls.m.has(KEYSET)).toBe(false);
    expect(ls.m.get('dawa.deviceId')).toBe('dev-1');
    expect(ls.m.get(IN_STORE_MARK)).toBe('1');
    expect(getSecret(DEVICE)).toBe('dk');
    expect(secretsInCredentialStore()).toBe(true);
  });

  it('keeps changes in the credential store only', async () => {
    const s = shell();
    await loadDeviceSecrets(s.invoke);
    setSecret(SYNC, 's1');
    setSecret(DRIVE, 'd1');
    expect(getSecret(SYNC)).toBe('s1');
    await flushDeviceSecrets();
    expect(s.kept.get(SYNC)).toBe('s1');
    expect(ls.m.has(SYNC)).toBe(false);
    removeSecret(DRIVE);
    expect(getSecret(DRIVE)).toBeNull();
    await flushDeviceSecrets();
    expect(s.kept.has(DRIVE)).toBe(false);

    // The next start reads them from the credential store.
    resetDeviceSecretsForTest();
    await loadDeviceSecrets(s.invoke);
    expect(getSecret(SYNC)).toBe('s1');
    expect(getSecret(DRIVE)).toBeNull();
  });

  it('a change the credential store refuses is kept in local storage and moved over later', async () => {
    const s = shell();
    await loadDeviceSecrets(s.invoke);
    s.fail.write = true;
    setSecret(SYNC, 's2');
    await flushDeviceSecrets();
    expect(ls.m.get(SYNC)).toBe('s2');
    expect(getSecret(SYNC)).toBe('s2');

    s.fail.write = false;
    resetDeviceSecretsForTest();
    await loadDeviceSecrets(s.invoke);
    expect(s.kept.get(SYNC)).toBe('s2');
    expect(ls.m.has(SYNC)).toBe(false);
    expect(getSecret(SYNC)).toBe('s2');
  });

  it('a removal the credential store refuses does not bring the old key back', async () => {
    const s = shell();
    ls.m.set(SYNC, 'old');
    await loadDeviceSecrets(s.invoke);
    s.fail.delete = true;
    removeSecret(SYNC);
    await flushDeviceSecrets();
    expect(ls.m.get(SYNC)).toBe(REMOVED_MARK);
    expect(getSecret(SYNC)).toBeNull();

    // Next start, with the credential store answering again.
    s.fail.delete = false;
    resetDeviceSecretsForTest();
    await loadDeviceSecrets(s.invoke);
    expect(getSecret(SYNC)).toBeNull();
    expect(s.kept.has(SYNC)).toBe(false);
    expect(ls.m.has(SYNC)).toBe(false);
  });

  it('when moving over fails, the keys stay in local storage and are still used', async () => {
    const s = shell({ write: true });
    ls.m.set(DEVICE, 'dk');
    expect(await loadDeviceSecrets(s.invoke)).toBe('ok');
    expect(ls.m.get(DEVICE)).toBe('dk');
    expect(getSecret(DEVICE)).toBe('dk');
  });

  it('does not start without the kept keys when the credential store does not answer', async () => {
    const s = shell();
    ls.m.set(DEVICE, 'dk');
    await loadDeviceSecrets(s.invoke);
    s.fail.read = 'Credential Manager is not running';
    resetDeviceSecretsForTest();
    expect(await loadDeviceSecrets(s.invoke)).toBe('unreadable');
    // Nothing was changed, and no new key may be made in local storage meanwhile.
    expect(s.kept.get(DEVICE)).toBe('dk');
    expect(ls.m.has(DEVICE)).toBe(false);
  });

  it('does not start when one kept key cannot be read, so no new key is made in its place', async () => {
    const s = shell();
    ls.m.set(DEVICE, 'dk');
    ls.m.set(SYNC, 'sk');
    await loadDeviceSecrets(s.invoke);
    expect(ls.m.has(DEVICE)).toBe(false);
    s.fail.unreadable = [DEVICE];
    resetDeviceSecretsForTest();
    expect(await loadDeviceSecrets(s.invoke)).toBe('unreadable');
    expect(getSecret(DEVICE)).toBeNull();
    expect(s.kept.get(DEVICE)).toBe('dk');
    expect(s.calls.filter((c) => c !== 'secrets_read_all')).toEqual([
      'secrets_write',
      'secrets_write',
    ]);
    // A newer copy still in local storage is used, and moved over, as before.
    ls.m.set(DEVICE, 'dk2');
    resetDeviceSecretsForTest();
    expect(await loadDeviceSecrets(s.invoke)).toBe('ok');
    expect(getSecret(DEVICE)).toBe('dk2');
  });

  it('a fresh profile does not take over keys an earlier install left in the credential store', async () => {
    const s = shell({ unreadable: [SYNC] });
    // The app folder was deleted: the credential store still holds the old install's values.
    for (const [k, v] of [
      [DEVICE, 'old-dk'],
      [SYNC, 'old-sk'],
      [KEYSET, 'old-ks'],
      [DRIVE, 'old-dl'],
    ] as const)
      s.kept.set(k, v);
    expect(await loadDeviceSecrets(s.invoke)).toBe('ok');
    for (const name of [DEVICE, SYNC, KEYSET, DRIVE] as const) expect(getSecret(name)).toBeNull();
    expect(ls.m.get(IN_STORE_MARK)).toBe('1');
    // Not removed: a new value overwrites each one when this profile first keeps it.
    expect(s.calls).not.toContain('secrets_delete');
    setSecret(DEVICE, 'new-dk');
    setSecret(KEYSET, 'new-ks');
    await flushDeviceSecrets();
    expect(s.kept.get(DEVICE)).toBe('new-dk');

    // Later starts use what this profile kept, and still ignore the rest.
    resetDeviceSecretsForTest();
    expect(await loadDeviceSecrets(s.invoke)).toBe('ok');
    expect(getSecret(DEVICE)).toBe('new-dk');
    expect(getSecret(KEYSET)).toBe('new-ks');
    expect(getSecret(SYNC)).toBeNull();
    expect(getSecret(DRIVE)).toBeNull();
    expect(JSON.parse(ls.m.get(LEFTOVER_KEY) ?? '[]')).toEqual([SYNC, DRIVE].sort());
    setSecret(DRIVE, 'new-dl');
    removeSecret(SYNC);
    await flushDeviceSecrets();
    expect(ls.m.has(LEFTOVER_KEY)).toBe(false);
    resetDeviceSecretsForTest();
    await loadDeviceSecrets(s.invoke);
    expect(getSecret(DRIVE)).toBe('new-dl');
  });

  it('marks the keys as moved before taking them out of local storage', async () => {
    const s = shell();
    ls.m.set(DEVICE, 'dk');
    // The app stops while it takes the moved copies out of local storage.
    const stopping = {
      ...ls.store,
      removeItem: (k: string) => {
        if (k === DEVICE) throw new Error('stopped');
        ls.store.removeItem(k);
      },
    };
    await expect(loadDeviceSecrets(s.invoke, stopping)).rejects.toThrow('stopped');
    expect(ls.m.get(IN_STORE_MARK)).toBe('1');
    expect(s.kept.get(DEVICE)).toBe('dk');

    // The next start keeps the same device key, from either copy.
    resetDeviceSecretsForTest();
    expect(await loadDeviceSecrets(s.invoke)).toBe('ok');
    expect(getSecret(DEVICE)).toBe('dk');
    ls.m.delete(DEVICE);
    resetDeviceSecretsForTest();
    expect(await loadDeviceSecrets(s.invoke)).toBe('ok');
    expect(getSecret(DEVICE)).toBe('dk');
  });

  it('a computer with no credential store for them keeps them in local storage', async () => {
    const s = shell({ read: 'SECRET_STORE_UNAVAILABLE' });
    ls.m.set(DEVICE, 'dk');
    expect(await loadDeviceSecrets(s.invoke)).toBe('ok');
    expect(ls.m.get(DEVICE)).toBe('dk');
    expect(ls.m.has(IN_STORE_MARK)).toBe(false);
    expect(getSecret(DEVICE)).toBe('dk');
    setSecret(SYNC, 's');
    expect(ls.m.get(SYNC)).toBe('s');
  });

  it('an erase removes them from the credential store, all but those a start over keeps', async () => {
    const s = shell();
    for (const [k, v] of [
      [DEVICE, 'dk'],
      [SYNC, 'sk'],
      [KEYSET, 'ks'],
      [DRIVE, 'dl'],
    ] as const)
      ls.m.set(k, v);
    await loadDeviceSecrets(s.invoke);
    expect(await clearDeviceSecrets(s.invoke, [DEVICE, KEYSET])).toEqual([]);
    expect([...s.kept.keys()].sort()).toEqual([KEYSET, DEVICE].sort());
    expect(getSecret(SYNC)).toBeNull();
    expect(getSecret(DEVICE)).toBe('dk');
    expect(await clearDeviceSecrets(s.invoke)).toEqual([]);
    expect(s.kept.size).toBe(0);
  });

  it('an erase says what it could not remove, and is a no-op where there is no store', async () => {
    const s = shell();
    ls.m.set(SYNC, 'sk');
    await loadDeviceSecrets(s.invoke);
    s.fail.delete = true;
    expect(await clearDeviceSecrets(s.invoke)).toHaveLength(4);
    expect(await clearDeviceSecrets(null)).toEqual([]);
    const none = shell({ read: 'SECRET_STORE_UNAVAILABLE' });
    const noStore: NativeInvoke = (cmd, args) =>
      cmd === 'secrets_delete'
        ? Promise.reject(new Error('SECRET_STORE_UNAVAILABLE'))
        : none.invoke(cmd, args);
    expect(await clearDeviceSecrets(noStore)).toEqual([]);
  });
});

describe('Android secure storage', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { userAgent: 'Android' });
    Object.assign(window, { __TAURI_INTERNALS__: {}, dispatchEvent: vi.fn() });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('blocks setup if the Keystore is unavailable even on first use', async () => {
    expect(await loadDeviceSecrets(null)).toBe('unreadable');
    expect(await loadDeviceSecrets(shell({ read: 'SECRET_STORE_UNAVAILABLE' }).invoke)).toBe(
      'unreadable',
    );
    expect(() => setSecret(DEVICE, 'key')).toThrow();
    expect(ls.m.has(DEVICE)).toBe(false);
  });

  it('requires read-back on upgrade and retains the old copy only until verified', async () => {
    const phone = shell({ write: true });
    ls.m.set(DEVICE, 'old');
    expect(await loadDeviceSecrets(phone.invoke)).toBe('unreadable');
    expect(ls.m.get(DEVICE)).toBe('old');
    phone.fail.write = false;
    expect(await loadDeviceSecrets(phone.invoke)).toBe('ok');
    expect(ls.m.has(DEVICE)).toBe(false);
    expect(phone.kept.get(DEVICE)).toBe('old');
    expect(await loadDeviceSecrets(phone.invoke)).toBe('ok');
    expect(getSecret(DEVICE)).toBe('old');
  });

  it('keeps join and reset material protected across restarts and clears it on a fresh wipe', async () => {
    const phone = shell();
    const pending = 'dawa.sync.joining.v1';
    const reset = 'dawa.start-over.v1';
    ls.m.set(pending, 'practice');
    await loadDeviceSecrets(phone.invoke);
    await savePhoneReset('recovery');
    expect(ls.m.has(pending) || ls.m.has(reset)).toBe(false);
    await loadDeviceSecrets(phone.invoke);
    expect(getSecret(pending)).toBe('practice');
    expect(getSecret(reset)).toBe('recovery');
    expect(await clearDeviceSecrets(phone.invoke, [reset])).toEqual([]);
    expect(phone.kept.size).toBe(1);
    await savePhoneReset(null);
    expect(phone.kept.size).toBe(0);
  });

  const code = joinUrl('https://staging.dawatill.app', {
    licenceId: 'test',
    fromDevice: 'desktop',
    pharmacy: 'Practice',
    key: 'A'.repeat(43),
    pairing: 'B'.repeat(24),
  });
  it('only accepts complete matching-environment pharmacy codes', () => {
    expect(readPhoneCode(code, true).fromDevice).toBe('desktop');
    for (const value of [
      code.replace('staging.', 'app.'),
      code.replace('staging.', 'staging.example.'),
      code.split('#')[0] ?? '',
      code.replace('?join', '?lan'),
      code.split('&p=')[0] ?? '',
      'invalid',
    ]) {
      expect(() => readPhoneCode(value, true)).toThrow();
    }
    expect(() => readPhoneCode(code, false)).toThrow();
    expect(readPhoneCode(code.replace('staging.', 'app.'), false).licenceId).toBe('test');
  });
  it('persists the scanned join only in secure storage and never replaces an active join', async () => {
    const phone = shell();
    await loadDeviceSecrets(phone.invoke);
    const request = readPhoneCode(code, true);
    await keepPhoneJoin(request);
    expect(ls.m.has('dawa.sync.joining.v1')).toBe(false);
    await loadDeviceSecrets(phone.invoke);
    expect(pendingJoin()).toEqual(request);
    await expect(keepPhoneJoin({ ...request, key: 'C'.repeat(43) })).rejects.toThrow();
    phone.fail.delete = true;
    setPendingJoin(null);
    await expect(flushDeviceSecrets()).rejects.toThrow('Android');
    expect(ls.m.has('dawa.sync.joining.v1')).toBe(false);
  });
  it('keeps the user on setup if the join cannot be stored', async () => {
    const phone = shell({ write: true });
    await loadDeviceSecrets(phone.invoke);
    await expect(keepPhoneJoin(readPhoneCode(code, true))).rejects.toThrow('Android');
    expect(pendingJoin()).toBeNull();
    expect(ls.m.has('dawa.sync.joining.v1')).toBe(false);
  });

  it('reports failed writes without a plaintext fallback', async () => {
    const phone = shell({ write: true });
    expect(await loadDeviceSecrets(phone.invoke)).toBe('ok');
    setSecret(SYNC, 'test');
    await expect(flushDeviceSecrets()).rejects.toThrow('Android');
    expect(getSecret(SYNC)).toBeNull();
    expect(ls.m.has(SYNC)).toBe(false);
    expect(window.dispatchEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'dawa-store-failed' }),
    );
  });
});
