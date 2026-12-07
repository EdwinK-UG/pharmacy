import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ownerSetupPhase } from './join-guard.js';
import { newSyncKey, saveSyncSecret, setPendingJoin } from './sync-key.js';

const noLicence = () => Promise.resolve(null);
const single = () =>
  Promise.resolve({ licence: { licenceId: 'lic_SIM01', devices: [{ deviceId: 'dev-phone' }] } });
const shared = () =>
  Promise.resolve({
    licence: {
      licenceId: 'lic_SIM01',
      devices: [{ deviceId: 'dev-phone' }, { deviceId: 'dev-pc' }],
    },
  });

describe('a device of a shared pharmacy never sets up its own owner', () => {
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

  it.each([noLicence, single, shared])(
    'refuses owner setup with a sync key',
    async (readLicence) => {
      saveSyncSecret({ key: newSyncKey(), licenceId: 'lic_SIM01' });
      expect(await ownerSetupPhase(false, readLicence)).toBe('awaiting_data');
    },
  );

  it.each([noLicence, single, shared])(
    'refuses owner setup during a pending join',
    async (readLicence) => {
      setPendingJoin({
        key: newSyncKey(),
        licenceId: 'lic_SIM01',
        fromDevice: 'dev-other',
        pharmacy: 'Test Pharmacy',
      });
      expect(await ownerSetupPhase(false, readLicence)).toBe('awaiting_data');
    },
  );

  it('lets the installed pharmacy set up an owner when the stored key belongs elsewhere', async () => {
    saveSyncSecret({ key: newSyncKey(), licenceId: 'lic_OTHER' });
    expect(await ownerSetupPhase(false, single)).toBe('first_run');
  });

  it('refuses owner setup when the ledger read fails', async () => {
    const readLicence = () => Promise.reject(new Error('Licence read failed'));
    expect(await ownerSetupPhase(false, readLicence)).toBe('awaiting_data');
  });

  it('refuses owner setup when local storage cannot be read', async () => {
    vi.stubGlobal('window', {
      get localStorage() {
        throw new Error('Storage unavailable');
      },
    });
    expect(await ownerSetupPhase(false, noLicence)).toBe('awaiting_data');
  });

  it.each([noLicence, single, shared])(
    'lets a fresh device set up its own owner',
    async (readLicence) => {
      expect(await ownerSetupPhase(false, readLicence)).toBe('first_run');
    },
  );

  it('goes to sign-in when users have arrived', async () => {
    const readLicence = vi.fn(noLicence);
    expect(await ownerSetupPhase(true, readLicence)).toBe('ready');
    expect(readLicence).not.toHaveBeenCalled();
  });
});
