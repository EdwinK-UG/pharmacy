/**
 * Review #164: the projection checkpoint is set after an upgrade or a restore only on a device that
 * syncs, by the same test `SyncProvider` starts sync on. Made-up licence ids only.
 */
import type { Licence } from '@dawa/licensing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncIsSetUp } from './checkpoint-gate.js';
import { newSyncKey, saveSyncSecret } from './sync-key.js';

const withLicence = (features: string[]) => ({
  readLicence: () =>
    Promise.resolve({
      licence: { licenceId: 'lic_GATE01', kid: 'k-prod', features } as unknown as Licence,
    } as never),
});

describe('syncIsSetUp', () => {
  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
      },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('is true only with a licence that includes sync and this device’s key for it', async () => {
    expect(await syncIsSetUp(withLicence(['cloud-sync']))).toBe(false);
    saveSyncSecret({ key: newSyncKey(), licenceId: 'lic_GATE01' });
    expect(await syncIsSetUp(withLicence(['cloud-sync']))).toBe(true);
    expect(await syncIsSetUp(withLicence([]))).toBe(false);
  });

  it('is false with a key for another licence, with no licence, or when the read fails', async () => {
    saveSyncSecret({ key: newSyncKey(), licenceId: 'lic_OTHER' });
    expect(await syncIsSetUp(withLicence(['cloud-sync']))).toBe(false);
    expect(await syncIsSetUp({ readLicence: () => Promise.resolve(null) })).toBe(false);
    expect(await syncIsSetUp({ readLicence: () => Promise.reject(new Error('busy')) })).toBe(false);
  });
});
