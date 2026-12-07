import { describe, expect, it } from 'vitest';
import type { StartOverSnapshot } from '@dawa/core';
import { canConfirmStartOver } from './confirmation.js';
import {
  clearOrphanStartOverSnapshot,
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
