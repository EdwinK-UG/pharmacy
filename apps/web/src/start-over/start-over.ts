import { isAndroidShell } from '../android-shell.js';
import { savePhoneReset } from '../sync/device-secrets.js';
import {
  buildStartOverSnapshot,
  generateUlid,
  hasStartOverSyncHistory,
  sha256Hex,
  type StartOverMode,
} from '@dawa/core';
import { TEST_LICENCE_ID } from '@dawa/licensing';
import { checkStartOverInMemory, getAppLedger, getTauriInvoke } from '../db/client.js';
import { wipeBrowserForStartOver } from '../demo/reset.js';
import { confirmWipeNatively, forgetNativeWipeConfirm, wipeDeclined } from '../sync/fresh-start.js';
import { getSecret, IN_STORE_MARK, LEFTOVER_KEY, type SecretName } from '../sync/device-secrets.js';
import { loadSyncSecret, pendingJoin } from '../sync/sync-key.js';
import {
  prepareSharedStartOver,
  publishNewLedger,
  resetCloudCopy,
  ResetDeclined,
} from './remote-reset.js';
import {
  START_OVER_FILE,
  START_OVER_NOTE,
  clearOrphanStartOverSnapshot,
  dropUnstartedStartOver,
  resumeStartOver,
  stageStartOver,
  seedLicence,
  type StartOverDriver,
  type StartOverNote,
} from './journal.js';

/** This device's own keys that a start over keeps (in the credential store on the desktop). */
const IDENTITY_SECRETS: readonly SecretName[] = ['dawa.device.key.v1', 'dawa.backup.keyset.v1'];
const IDENTITY_KEYS = new Set<string>([
  START_OVER_NOTE,
  'dawa.deviceId',
  IN_STORE_MARK,
  LEFTOVER_KEY,
  ...IDENTITY_SECRETS,
]);
const SETUP_KEYS = new Set([
  'dawa.print.settings.v1',
  'dawa.appearance.v1',
  'dawa.scanner.gs1SeparatorSubstitute',
  'dawa.reading.device',
  'dawa.reader.flags',
]);

export function startOverShared(
  ls: Pick<Storage, 'getItem' | 'length' | 'key'> = localStorage,
): boolean {
  if (
    [
      'dawa.sync.v1',
      'dawa.sync.joining.v1',
      'dawa.sync.eraseAndJoin',
      'dawa.lan.pending',
      'dawa.lan.hubOn',
    ].some((k) => ls.getItem(k) !== null) ||
    (isAndroidShell() &&
      (getSecret('dawa.sync.joining.v1') !== null ||
        getSecret('dawa.sync.eraseAndJoin') !== null)) ||
    getSecret('dawa.sync.v1') !== null
  )
    return true;
  for (let i = 0; i < ls.length; i++) {
    if (ls.key(i)?.startsWith('dawa.lan.hub.')) return true;
  }
  return false;
}

function clearResetStorage(mode: StartOverMode): void {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const key = localStorage.key(i);
    if (key && !IDENTITY_KEYS.has(key) && (mode !== 'keep' || !SETUP_KEYS.has(key)))
      localStorage.removeItem(key);
  }
}

export async function startOverLedgerShared(): Promise<boolean> {
  const { db, deviceId } = await getAppLedger();
  return hasStartOverSyncHistory(db, deviceId);
}

function seedAudit(note: StartOverNote) {
  return {
    resetId: note.id,
    ownerName: note.ownerName,
    at: note.at,
    backupChecksum: note.backupChecksum,
  };
}

function driver(): StartOverDriver {
  const invoke = getTauriInvoke();
  return {
    readNote: () => {
      const raw = isAndroidShell()
        ? getSecret(START_OVER_NOTE)
        : localStorage.getItem(START_OVER_NOTE);
      if (raw === null) return null;
      const note = JSON.parse(raw) as StartOverNote;
      if (
        !['relay', 'wipe', 'seed', 'publish', 'cleanup'].includes(note.step) ||
        !['keep', 'everything'].includes(note.mode) ||
        !note.id ||
        !Number.isFinite(Date.parse(note.at))
      )
        throw new Error('The start-over request could not be read.');
      return note;
    },
    saveNote: (note) =>
      isAndroidShell()
        ? savePhoneReset(JSON.stringify(note))
        : localStorage.setItem(START_OVER_NOTE, JSON.stringify(note)),
    clearNote: () =>
      isAndroidShell() ? savePhoneReset(null) : localStorage.removeItem(START_OVER_NOTE),
    writeSnapshot: async (text) => {
      if (invoke) {
        await invoke('start_over_snapshot', { action: 'write', contents: text });
        return;
      }
      const root = await navigator.storage.getDirectory();
      const file = await root.getFileHandle(START_OVER_FILE, { create: true });
      const writer = await file.createWritable();
      await writer.write(text);
      await writer.close();
    },
    readSnapshot: async () => {
      if (invoke) return invoke<string>('start_over_snapshot', { action: 'read' });
      const root = await navigator.storage.getDirectory();
      return (await (await root.getFileHandle(START_OVER_FILE)).getFile()).text();
    },
    deleteSnapshot: async () => {
      if (invoke) {
        await invoke('start_over_snapshot', { action: 'remove' });
        return;
      }
      if (typeof navigator.storage?.getDirectory !== 'function') return;
      const root = await navigator.storage.getDirectory();
      try {
        await root.removeEntry(START_OVER_FILE);
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'NotFoundError')) throw err;
      }
    },
    digest: sha256Hex,
    checkSeed: async (snapshot, note) => {
      const { bus } = await getAppLedger();
      await checkStartOverInMemory(
        bus,
        { ...snapshot, licence: seedLicence(note) },
        seedAudit(note),
      );
      if (!note.shared && (startOverShared() || (await startOverLedgerShared())))
        throw new Error('This device syncs with your other devices.');
    },
    resetRelay: resetCloudCopy,
    publish: publishNewLedger,
    wipe: async (mode) => {
      if (invoke) {
        let left: string[];
        try {
          left = await invoke<string[]>('device_wipe');
        } catch (err) {
          // The person said no in the computer's own window.
          if (wipeDeclined(err)) throw new WipeCancelled('Erasing was cancelled.', { cause: err });
          throw err;
        }
        if (left.length)
          throw new Error('Close other DawaTill windows to finish erasing this device.');
      }
      const left = await wipeBrowserForStartOver(
        START_OVER_FILE,
        () => clearResetStorage(mode),
        isAndroidShell() ? [...IDENTITY_SECRETS, START_OVER_NOTE] : IDENTITY_SECRETS,
      );
      if (left.length)
        throw new Error('Close other DawaTill windows to finish erasing this device.');
    },
    seed: async (snapshot, note) => {
      await getAppLedger({
        snapshot,
        audit: seedAudit(note),
      });
    },
  };
}

export async function requestStartOver(
  mode: StartOverMode,
  ownerId: string,
  backupChecksum: string,
) {
  await withStartOverLock(async () => {
    if (pendingJoin()) throw new Error('Finish joining the pharmacy before starting over.');
    const { db, bus, deviceId } = await getAppLedger();
    const now = Date.now();
    const licence = await bus.readLicence(now);
    if (!licence?.licence || (mode === 'keep' && !licence.status.canWrite))
      throw new Error('A writable licence is needed to start over and keep setup.');
    if (
      !/^(sha256:)?[a-f0-9]{64}$/.test(backupChecksum) &&
      !(
        __DAWA_TEST_MODE__ &&
        licence.licence.licenceId === TEST_LICENCE_ID &&
        backupChecksum === 'none (test)'
      )
    )
      throw new Error('Save a backup file first.');
    const shared = startOverShared() || (await hasStartOverSyncHistory(db, deviceId));
    if (shared && (!licence.status.canWrite || !loadSyncSecret(licence.licence.licenceId))) {
      throw new Error('Connect this device to the internet and sync before starting over.');
    }
    const snapshot = await buildStartOverSnapshot(db, deviceId, ownerId, mode, {
      sharedReset: shared,
    });
    const plan = shared
      ? await prepareSharedStartOver(licence.licence, snapshot.licence.licenceJson, deviceId)
      : undefined;
    // On the desktop the computer's own window asks too, before anything is changed.
    if (!(await confirmWipeNatively(getTauriInvoke(), 'start_over')))
      throw new Error('Start over was cancelled. Nothing was erased.');
    try {
      await stageStartOver(driver(), mode, snapshot, {
        id: plan?.reset.id ?? generateUlid(now),
        at: new Date(now).toISOString(),
        backupChecksum,
        ...(plan ? { shared: plan } : {}),
      });
    } catch (err) {
      // The yes was for this start over: one that did not get ready may not erase later.
      await forgetNativeWipeConfirm(getTauriInvoke());
      throw err;
    }
  });
  window.location.reload();
}

export function runPendingStartOver(): Promise<void> {
  return withStartOverLock(async () => {
    const recovery = driver();
    try {
      await resumeStartOver(recovery);
    } catch (err) {
      if (err instanceof ResetDeclined && recovery.readNote()?.step === 'relay') {
        await recovery.deleteSnapshot();
        recovery.clearNote();
      }
      // A no before erasing, with nothing sent anywhere yet: drop the request, as if never asked.
      if (err instanceof WipeCancelled) await dropUnstartedStartOver(recovery);
      throw err;
    }
  });
}

export { ResetDeclined };

/**
 * The person said no to erasing in the computer's own window. Before anything was sent, the
 * request is dropped and the records stay as they were; after the pharmacy's copy was reset, the
 * request stays and the next start asks again.
 */
export class WipeCancelled extends ResetDeclined {}

export function cleanStartOverOnStartup(): Promise<void> {
  return withStartOverLock(() => clearOrphanStartOverSnapshot(driver()));
}

async function withStartOverLock(work: () => Promise<void>): Promise<void> {
  if (navigator.locks) await navigator.locks.request(START_OVER_NOTE, work);
  else await work();
}
