import { describe, expect, it } from 'vitest';
import type { StartOverSnapshot } from '@dawa/core';
import {
  generateDeviceKeyPair,
  signPharmacyHistoryReset,
  signPharmacyReset,
} from '@dawa/licensing';
import { canConfirmStartOver } from './confirmation.js';
import {
  clearOrphanStartOverSnapshot,
  dropUnstartedStartOver,
  stageStartOver,
  resumeStartOver,
  type StartOverDriver,
  type StartOverNote,
} from './journal.js';
import { startOverShared } from './start-over.js';

const setup: StartOverSnapshot = {
  ownerId: 'owner-fixture',
  ownerName: 'Test Owner',
  licence: { licenceJson: '{}', installedAt: '2026-12-01' },
  setup: [
    {
      type: 'product.upserted',
      payload: { productId: 'p1', fields: { brandName: 'Test tablets' } },
    },
  ],
};
const meta = { id: 'fixture-reset', at: '2026-12-07T12:00:00Z', backupChecksum: 'none (test)' };

function harness() {
  let note: StartOverNote | null = null;
  let file: string | null = null;
  let ledger = 'old';
  const driver: StartOverDriver = {
    readNote: () => note,
    saveNote: (saved) => {
      note = saved;
    },
    clearNote: () => {
      note = null;
    },
    writeSnapshot: (text) => {
      file = text;
      return Promise.resolve();
    },
    readSnapshot: () =>
      file === null ? Promise.reject(new Error('Missing file')) : Promise.resolve(file),
    deleteSnapshot: () => {
      file = null;
      return Promise.resolve();
    },
    checkSeed: () => Promise.resolve(),
    resetRelay: () => Promise.resolve(undefined),
    publish: () => Promise.resolve(),
    digest: (text) => Promise.resolve(text),
    wipe: () => {
      ledger = '';
      return Promise.resolve();
    },
    seed: (snapshot, next) => {
      if (ledger !== '' && ledger !== next.id) return Promise.reject(new Error('Existing ledger'));
      ledger = next.id;
      expect(snapshot).toEqual(next.mode === 'keep' ? setup : { ...setup, setup: [] });
      return Promise.resolve();
    },
  };
  return { driver, ledger: () => ledger, file: () => file };
}

describe('start-over journal', () => {
  it.each(['writeSnapshot', 'wipe', 'seed', 'deleteSnapshot'] as const)(
    'can resume after interruption following %s',
    async (method) => {
      const { driver, ledger, file } = harness();
      if (method !== 'writeSnapshot') await stageStartOver(driver, 'keep', setup, meta);
      const finished = driver[method] as (...args: unknown[]) => Promise<void>;
      Object.assign(driver, {
        [method]: async (...args: unknown[]) => {
          await finished(...args);
          throw new Error('Interrupted');
        },
      });
      if (method === 'writeSnapshot') {
        await expect(stageStartOver(driver, 'keep', setup, meta)).rejects.toThrow('Interrupted');
        await resumeStartOver(driver);
        expect(ledger()).toBe('old');
        expect(driver.readNote()).toBeNull();
        Object.assign(driver, { [method]: finished });
        await stageStartOver(driver, 'keep', setup, meta);
      } else {
        await expect(resumeStartOver(driver)).rejects.toThrow('Interrupted');
        expect(driver.readNote()).not.toBeNull();
        Object.assign(driver, { [method]: finished });
      }
      await resumeStartOver(driver);
      expect(ledger()).toBe(meta.id);
      expect(file()).toBeNull();
      expect(driver.readNote()).toBeNull();
    },
  );

  it.each(['resetRelay', 'wipe', 'seed', 'publish', 'deleteSnapshot'] as const)(
    'resumes a shared reset after interruption in %s using the same reset ID',
    async (interrupted) => {
      const { driver, ledger, file } = harness();
      const { secretKeyHex } = generateDeviceKeyPair();
      const id = crypto.randomUUID();
      const by = 'test-owner-device';
      const licenceId = 'lic_fixture';
      const oldKid = '1'.repeat(16);
      const reset = signPharmacyReset(
        {
          v: 1,
          id,
          by,
          at: meta.at,
          licenceId,
          oldKid,
          newKid: '2'.repeat(16),
          notices: [],
        },
        secretKeyHex,
      );
      const history = signPharmacyHistoryReset(
        { id, by, licenceId, oldKid, at: meta.at },
        secretKeyHex,
      );
      const shared = { reset, history, previousKey: 'old-key', nextKey: 'next-key' };
      const calls: string[] = [];
      const committed = new Set<string>();
      driver.resetRelay = (note) => {
        expect(driver.readNote()?.shared?.reset.id).toBe(id);
        expect(note.shared?.previousKey).toBe('old-key');
        calls.push('relay');
        if (!note.shared) throw new Error('Missing reset');
        committed.add(note.shared.reset.id);
        return Promise.resolve(undefined);
      };
      driver.publish = (note) => {
        expect(note.shared?.reset.id).toBe(id);
        expect(note.shared?.previousKey).toBeUndefined();
        expect(ledger()).toBe(meta.id);
        calls.push('publish');
        return Promise.resolve();
      };
      await stageStartOver(driver, 'keep', setup, { ...meta, shared });
      expect(driver.readNote()?.step).toBe('relay');
      const run = driver[interrupted] as (...args: unknown[]) => Promise<void>;
      Object.assign(driver, {
        [interrupted]: async (...args: unknown[]) => {
          await run(...args);
          throw new Error('Interrupted');
        },
      });
      await expect(resumeStartOver(driver)).rejects.toThrow('Interrupted');
      expect(driver.readNote()?.shared?.reset.id).toBe(id);
      Object.assign(driver, { [interrupted]: run });
      await resumeStartOver(driver);
      expect(committed).toEqual(new Set([id]));
      expect(calls.filter((call) => call === 'relay')).toHaveLength(
        interrupted === 'resetRelay' ? 2 : 1,
      );
      expect(calls.filter((call) => call === 'publish')).toHaveLength(
        interrupted === 'publish' ? 2 : 1,
      );
      expect(ledger()).toBe(meta.id);
      expect(file()).toBeNull();
      expect(driver.readNote()).toBeNull();
    },
  );

  it('keeps the original ledger and writes no reset files when the dry run fails', async () => {
    const { driver, ledger, file } = harness();
    driver.checkSeed = () => Promise.reject(new Error('Invalid setup'));
    await expect(stageStartOver(driver, 'keep', setup, meta)).rejects.toThrow(
      'Could not restore the saved setup in a test ledger. No data was erased.',
    );
    expect(ledger()).toBe('old');
    expect(file()).toBeNull();
    expect(driver.readNote()).toBeNull();
  });

  it('removes an orphaned snapshot but keeps a snapshot with a pending start-over note', async () => {
    const { driver, ledger, file } = harness();
    await driver.writeSnapshot('setup with a credential hash');
    await clearOrphanStartOverSnapshot(driver);
    expect(file()).toBeNull();
    expect(ledger()).toBe('old');

    await stageStartOver(driver, 'keep', setup, meta);
    await clearOrphanStartOverSnapshot(driver);
    expect(file()).not.toBeNull();
    expect(driver.readNote()?.step).toBe('wipe');
  });

  it('refuses to erase when the saved setup cannot be verified', async () => {
    const { driver, ledger } = harness();
    await stageStartOver(driver, 'keep', setup, meta);
    driver.readSnapshot = () => Promise.resolve('[]');
    await expect(resumeStartOver(driver)).rejects.toThrow('could not be checked');
    expect(ledger()).toBe('old');
    expect(driver.readNote()?.step).toBe('wipe');
  });

  it('a no to erasing drops a request that has not touched anything yet', async () => {
    const { driver, ledger, file } = harness();
    await stageStartOver(driver, 'keep', setup, meta);
    driver.wipe = () => Promise.reject(new Error('Erasing was cancelled.'));
    await expect(resumeStartOver(driver)).rejects.toThrow('cancelled');
    expect(await dropUnstartedStartOver(driver)).toBe(true);
    expect(driver.readNote()).toBeNull();
    expect(file()).toBeNull();
    expect(ledger()).toBe('old');
  });

  it('a no to erasing after the shared copy was reset keeps the request for the next start', async () => {
    const { driver } = harness();
    await stageStartOver(driver, 'keep', setup, meta);
    const staged = driver.readNote();
    if (!staged) throw new Error('not staged');
    driver.saveNote({ ...staged, shared: {} as StartOverNote['shared'] });
    expect(await dropUnstartedStartOver(driver)).toBe(false);
    expect(driver.readNote()?.step).toBe('wipe');
  });

  it('erases everything with the licence and no setup file', async () => {
    const { driver, ledger, file } = harness();
    await stageStartOver(driver, 'everything', setup, meta);
    expect(file()).toBeNull();
    await resumeStartOver(driver);
    expect(ledger()).toBe(meta.id);
    expect(driver.readNote()).toBeNull();
  });
});

describe('start-over confirmation', () => {
  const allowed = {
    owner: true,
    shared: false,
    testBuild: false,
    skipBackup: false,
    backupChecksum: 'fixture',
    pharmacyName: 'Juniper Test Pharmacy',
    typedName: 'Juniper Test Pharmacy',
    pin: '1234',
  };
  it('requires the owner, an exact pharmacy name, PIN and backup', () => {
    expect(canConfirmStartOver(allowed)).toBe(true);
    for (const changes of [
      { owner: false },
      { shared: true },
      { typedName: 'Juniper Test Pharmacy ' },
      { pin: '' },
      { pin: 'oops' },
      { backupChecksum: null },
      { backupChecksum: null, skipBackup: true },
    ])
      expect(canConfirmStartOver({ ...allowed, ...changes })).toBe(false);
    expect(
      canConfirmStartOver({ ...allowed, backupChecksum: null, skipBackup: true, testBuild: true }),
    ).toBe(true);
  });

  it.each([
    'dawa.sync.v1',
    'dawa.sync.joining.v1',
    'dawa.sync.eraseAndJoin',
    'dawa.lan.pending',
    'dawa.lan.hubOn',
    'dawa.lan.hub.fixture',
  ])('blocks even an offline member or pending join stored under %s', (key) => {
    const store = {
      length: 1,
      key: () => key,
      getItem: (k: string) => (k === key ? 'fixture' : null),
    };
    expect(startOverShared(store)).toBe(true);
    expect(startOverShared({ length: 0, key: () => null, getItem: () => null })).toBe(false);
  });
});
