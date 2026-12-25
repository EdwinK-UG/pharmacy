import { isAndroidShell } from '../android-shell.js';
import { getSecret } from '../sync/device-secrets.js';
import type { StartOverMode, StartOverSnapshot } from '@dawa/core';
import type { PharmacyHistoryReset, PharmacyReset } from '@dawa/licensing';

export const START_OVER_NOTE = 'dawa.start-over.v1';
export const START_OVER_FILE = 'dawa-start-over.json';

export function startOverPending(): boolean {
  try {
    return (
      (isAndroidShell() ? getSecret(START_OVER_NOTE) : localStorage.getItem(START_OVER_NOTE)) !==
      null
    );
  } catch {
    return false;
  }
}

export interface SharedStartOver {
  reset: PharmacyReset;
  previousKey?: string;
  nextKey: string;
  history: PharmacyHistoryReset;
  licenceAfterReset?: string;
}

export interface StartOverNote {
  step: 'relay' | 'wipe' | 'seed' | 'publish' | 'cleanup';
  mode: StartOverMode;
  id: string;
  at: string;
  backupChecksum: string;
  ownerId: string;
  ownerName: string;
  licence: StartOverSnapshot['licence'];
  snapshotDigest?: string;
  shared?: SharedStartOver;
}

export interface StartOverDriver {
  readNote(): StartOverNote | null;
  saveNote(note: StartOverNote): void | Promise<void>;
  clearNote(): void | Promise<void>;
  writeSnapshot(text: string): Promise<void>;
  readSnapshot(): Promise<string>;
  deleteSnapshot(): Promise<void>;
  digest(text: string): Promise<string>;
  checkSeed(snapshot: StartOverSnapshot, note: StartOverNote): Promise<void>;
  resetRelay(note: StartOverNote): Promise<string | undefined>;
  publish(note: StartOverNote): Promise<void>;
  wipe(mode: StartOverMode): Promise<void>;
  seed(snapshot: StartOverSnapshot, note: StartOverNote): Promise<void>;
}

/** Save the kept setup before making the erase request visible to startup. */
export async function stageStartOver(
  driver: StartOverDriver,
  mode: StartOverMode,
  snapshot: StartOverSnapshot,
  audit: { id: string; at: string; backupChecksum: string; shared?: SharedStartOver },
) {
  if (driver.readNote()) throw new Error('A start-over request is already pending.');
  const { setup, ...identity } = snapshot;
  const note: StartOverNote = {
    ...identity,
    ...audit,
    mode,
    step: audit.shared ? 'relay' : 'wipe',
  };
  try {
    await driver.checkSeed(snapshot, note);
  } catch (err) {
    throw new Error('Could not restore the saved setup in a test ledger. No data was erased.', {
      cause: err,
    });
  }
  let snapshotDigest: string | undefined;
  if (mode === 'keep') {
    const text = JSON.stringify(setup);
    await driver.writeSnapshot(text);
    snapshotDigest = await driver.digest(text);
  }
  await driver.saveNote({
    ...note,
    ...(snapshotDigest ? { snapshotDigest } : {}),
  });
}

/** Remove an unfinished setup file only when there is no recovery request to use it. */
export async function clearOrphanStartOverSnapshot(
  driver: Pick<StartOverDriver, 'readNote' | 'deleteSnapshot'>,
): Promise<void> {
  if (driver.readNote() === null) await driver.deleteSnapshot();
}

export async function resumeStartOver(driver: StartOverDriver): Promise<void> {
  let note = driver.readNote();
  if (!note) return;
  if (note.step === 'relay' || note.step === 'wipe' || note.step === 'seed') {
    const setup = await readSetup(driver, note);
    if (note.step === 'relay') {
      const newerLicence = await driver.resetRelay(note);
      if (!note.shared) throw new Error('The pharmacy reset is missing.');
      const { previousKey: _previousKey, ...shared } = note.shared;
      note = {
        ...note,
        shared: { ...shared, ...(newerLicence ? { licenceAfterReset: newerLicence } : {}) },
        step: 'wipe',
      };
      await driver.saveNote(note);
    }
    if (note.step === 'wipe') {
      await driver.wipe(note.mode);
      note = { ...note, step: 'seed' };
      await driver.saveNote(note);
    }
    await driver.seed(
      {
        ownerId: note.ownerId,
        ownerName: note.ownerName,
        licence: seedLicence(note),
        setup,
      },
      note,
    );
    note = { ...note, step: note.shared ? 'publish' : 'cleanup' };
    await driver.saveNote(note);
  }
  if (note.step === 'publish') {
    await driver.publish(note);
    await driver.saveNote({ ...note, step: 'cleanup' });
  }
  // Cleanup is idempotent. A missing snapshot is fine only after the seed committed.
  await driver.deleteSnapshot();
  await driver.clearNote();
}

/**
 * After a no to erasing: when nothing was sent anywhere yet (not shared, still before the erase),
 * drop the request so the device starts as before. Returns whether it was dropped; otherwise the
 * request stays and the next start asks again.
 */
export async function dropUnstartedStartOver(
  driver: Pick<StartOverDriver, 'readNote' | 'clearNote' | 'deleteSnapshot'>,
): Promise<boolean> {
  const note = driver.readNote();
  if (note?.step !== 'wipe' || note.shared) return false;
  await driver.deleteSnapshot();
  await driver.clearNote();
  return true;
}

async function readSetup(
  driver: StartOverDriver,
  note: StartOverNote,
): Promise<StartOverSnapshot['setup']> {
  if (note.mode === 'everything') return [];
  const text = await driver.readSnapshot();
  if ((await driver.digest(text)) !== note.snapshotDigest)
    throw new Error('The saved setup could not be checked.');
  const setup: unknown = JSON.parse(text);
  if (!Array.isArray(setup)) throw new Error('The saved setup could not be read.');
  return setup as StartOverSnapshot['setup'];
}

export function seedLicence(note: StartOverNote): StartOverSnapshot['licence'] {
  const licenceJson = note.shared?.licenceAfterReset;
  return licenceJson ? { ...note.licence, licenceJson } : note.licence;
}
