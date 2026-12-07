import type { StartOverMode, StartOverSnapshot } from '@dawa/core';

export const START_OVER_NOTE = 'dawa.start-over.v1';
export const START_OVER_FILE = 'dawa-start-over.json';

export function startOverPending(): boolean {
  try {
    return localStorage.getItem(START_OVER_NOTE) !== null;
  } catch {
    return false;
  }
}

export interface StartOverNote {
  step: 'wipe' | 'seed' | 'cleanup';
  mode: StartOverMode;
  id: string;
  at: string;
  backupChecksum: string;
  ownerId: string;
  ownerName: string;
  licence: StartOverSnapshot['licence'];
  snapshotDigest?: string;
}

export interface StartOverDriver {
  readNote(): StartOverNote | null;
  saveNote(note: StartOverNote): void;
  clearNote(): void;
  writeSnapshot(text: string): Promise<void>;
  readSnapshot(): Promise<string>;
  deleteSnapshot(): Promise<void>;
  digest(text: string): Promise<string>;
  checkSeed(snapshot: StartOverSnapshot, note: StartOverNote): Promise<void>;
  wipe(mode: StartOverMode): Promise<void>;
  seed(snapshot: StartOverSnapshot, note: StartOverNote): Promise<void>;
}

/** Save the kept setup before making the erase request visible to startup. */
export async function stageStartOver(
  driver: StartOverDriver,
  mode: StartOverMode,
  snapshot: StartOverSnapshot,
  audit: { id: string; at: string; backupChecksum: string },
) {
  if (driver.readNote()) throw new Error('A start-over request is already pending.');
  const { setup, ...identity } = snapshot;
  const note = { ...identity, ...audit, mode, step: 'wipe' as const };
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
  driver.saveNote({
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
  const note = driver.readNote();
  if (!note) return;
  if (note.step !== 'cleanup') {
    const setup = await readSetup(driver, note);
    if (note.step === 'wipe') {
      await driver.wipe(note.mode);
      driver.saveNote({ ...note, step: 'seed' });
    }
    await driver.seed(
      {
        ownerId: note.ownerId,
        ownerName: note.ownerName,
        licence: note.licence,
        setup,
      },
      note,
    );
    driver.saveNote({ ...note, step: 'cleanup' });
  }
  // Cleanup is idempotent. A missing snapshot is fine only after the seed committed.
  await driver.deleteSnapshot();
  driver.clearNote();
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
