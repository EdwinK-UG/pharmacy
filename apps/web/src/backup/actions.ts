import { fileSha256, saveFile } from '../files/save-file.js';
import { testStamp } from '../test-build.js';
import {
  AuthService,
  AttemptLimiter,
  loadSettings,
  SYSTEM_PRINCIPAL_ID,
  type AppSettings,
} from '@dawa/core';
import {
  createBackupKeys,
  createFileBackup,
  driveStateAtHead,
  GDriveTransport,
  repairRestoreRecords,
  RestDriveApi,
  restoreFromBackup,
  restoreFromDrive,
  runDriveCycle,
  dbContentDigest,
  type BackupCredential,
  type BackupEnv,
  type DriveCycleResult,
  type RestoreResult,
  type SnapshotHold,
  type UploadSessions,
} from '@dawa/backup';
import { getCurrentUser } from '../auth/session.js';
import { getAppLedger } from '../db/client.js';
import { getLicenceStatus } from '../licence/store.js';
import { GoogleTokenProvider } from './driveAuth.js';
import {
  loadDriveLink,
  loadDriveState,
  loadKeyset,
  saveDriveState,
  saveKeyset,
} from './keystore.js';
import { afterRestore } from './after-restore.js';
import { publishBackupStatus, SNAPSHOT_OWED } from './status.js';

/**
 * Backup and restore actions for the app. Everything runs against the app's own ledger handle;
 * the heavy lifting (encryption, snapshot, restore, Drive) is in `@dawa/backup`.
 *
 * Only one snapshot or Drive pass runs at a time: they all read the whole database, and the
 * single SQLite connection is held for the duration of the read (a second one just queues).
 */
let chain: Promise<unknown> = Promise.resolve();

function serial<T>(work: () => Promise<T>): Promise<T> {
  const run = chain.then(work, work);
  chain = run.catch(() => undefined);
  return run;
}

export class NoKeysError extends Error {
  constructor() {
    super('Set up your backup passphrase first');
    this.name = 'NoKeysError';
  }
}

async function env(actor: 'user' | 'system'): Promise<BackupEnv> {
  const keyset = loadKeyset();
  if (!keyset) throw new NoKeysError();
  const { db, bus, deviceId } = await getAppLedger();
  const user = getCurrentUser();
  return {
    db,
    bus,
    deviceId,
    keyset,
    actorUserId: actor === 'system' || !user ? SYSTEM_PRINCIPAL_ID : user.id,
    verifiedLicenceId: getLicenceStatus()?.licenceId ?? null,
    testStamp: testStamp(),
  };
}

export function hasBackupKeys(): boolean {
  return loadKeyset() !== null;
}

/** Creates the data key, wraps it under the passphrase and a new recovery key. Shown ONCE. */
export async function setUpBackupKeys(
  passphrase: string,
): Promise<{ recoveryWords: string[]; recoveryQrText: string; rkid: string }> {
  // E2E builds may ask for a cheap Argon2 cost so browser tests do not spend seconds on it. The
  // cost is written into every backup header, so restore needs no such switch.
  const testCost = __DAWA_ENABLE_SPIKES__
    ? (window as unknown as { __DAWA_TEST_KDF_COST__?: { m: number; t: number; p: number } })
        .__DAWA_TEST_KDF_COST__
    : undefined;
  const made = await createBackupKeys(passphrase, testCost ? { cost: testCost } : {});
  saveKeyset(made.keyset);
  publishBackupStatus({ keysReady: true });
  return {
    recoveryWords: made.recoveryWords,
    recoveryQrText: made.recoveryQrText,
    rkid: made.keyset.rkid,
  };
}

/** "Back up now": an encrypted `.dawabak` file. Needs no internet. */
export function backupToFile(
  verifyDownload = false,
  approvedOwnerId?: string,
): Promise<{
  fileName: string;
  bytes: number;
  opCount: number;
  contentDigest: string;
  /** The full path on this computer (desktop app); null when the browser downloaded it. */
  savedTo: string | null;
  downloadDigest: string | null;
}> {
  return serial(async () => {
    const backup = await env('user');
    const taken = await createFileBackup(
      approvedOwnerId ? { ...backup, actorUserId: approvedOwnerId } : backup,
    );
    const saved = await saveFile(taken.fileName, taken.bytes, 'application/octet-stream');
    publishBackupStatus({ changed: Date.now() });
    return {
      fileName: taken.fileName,
      savedTo: saved.savedTo,
      bytes: taken.bytes.length,
      opCount: taken.meta.opCount,
      contentDigest: taken.meta.contentDigest,
      downloadDigest:
        verifyDownload && !saved.savedTo ? await fileSha256(taken.bytes as BufferSource) : null,
    };
  });
}

function driveTransport(): GDriveTransport | null {
  const keyset = loadKeyset();
  const link = loadDriveLink();
  if (!keyset || !link) return null;
  return new GDriveTransport(
    new RestDriveApi(driveTokens, undefined, undefined, driveUploadSessions),
    keyset,
  );
}

const driveTokens = new GoogleTokenProvider();
/**
 * Unfinished snapshot uploads, shared by every pass: the next pass carries on from what Drive
 * already has instead of sending the whole file again (memory only, like the held snapshot).
 */
const driveUploadSessions: UploadSessions = new Map();

export function resetDriveTokens(): void {
  driveTokens.invalidate();
}

export function isDriveConnected(): boolean {
  return loadDriveLink() !== null;
}

/**
 * A sealed Drive snapshot whose upload failed (R2-M1). The next attempt re-sends these bytes rather
 * than reading the whole database again, which would hold the only connection for seconds every
 * minute while Google cannot be reached. Memory only: a reload just takes a new snapshot.
 */
const driveHold: SnapshotHold = { current: null };

/** Forgets a held snapshot (about 10 MB) once Drive is disconnected or switched off. */
export function dropHeldDriveSnapshot(): void {
  driveHold.current = null;
}

/**
 * One Google Drive pass: the encrypted op segments of the changes since the last upload, and the
 * daily snapshot when it is due. Offline it fails quietly and is retried; nothing is lost.
 */
export function runDriveBackup(
  settings: AppSettings['backup']['drive'],
  force?: 'snapshot' | 'segment',
): Promise<DriveCycleResult | null> {
  return serial(async () => {
    const transport = driveTransport();
    if (!transport) {
      driveHold.current = null;
      return null;
    }
    publishBackupStatus({ driveRunning: true });
    try {
      const result = await runDriveCycle(await env('system'), transport, loadDriveState(), {
        segmentMinutes: settings.segmentMinutes,
        snapshotHours: settings.snapshotHours,
        ...(force ? { force } : {}),
        hold: driveHold,
        // What went up, and the snapshot back-off, are kept even when the pass then fails.
        onState: saveDriveState,
      });
      saveDriveState(result.state);
      publishBackupStatus({
        driveRunning: false,
        // A snapshot that still cannot go up stays on show while segments keep uploading.
        driveError: result.state.lastError,
        driveErrorKind: result.state.lastError ? SNAPSHOT_OWED : null,
        drivePending: result.pendingOps,
        driveLastOkMs: result.state.lastOkAtMs,
        changed: Date.now(),
      });
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      saveDriveState({ ...loadDriveState(), lastError: message });
      publishBackupStatus({
        driveRunning: false,
        driveError: message,
        driveErrorKind: err instanceof Error ? err.name : 'Error',
      });
      throw err;
    }
  });
}

export async function readBackupSettings(): Promise<AppSettings['backup']> {
  const { db } = await getAppLedger();
  return (await loadSettings(db)).backup;
}

export interface LastBackups {
  file: { at: string; bytes: number } | null;
  gdrive: { at: string; bytes: number } | null;
}

export async function readLastBackups(): Promise<LastBackups> {
  const { db } = await getAppLedger();
  const rows = await db.selectFrom('backup_status').selectAll().execute();
  const pick = (d: string) => {
    const r = rows.find((x) => x.destination === d);
    return r ? { at: r.last_at, bytes: r.last_bytes } : null;
  };
  return { file: pick('file'), gdrive: pick('gdrive') };
}

// ---- restore -----------------------------------------------------------------------------------

/** The steps after a restore, on the app's handle (its bus is the one the restore reopened). */
async function finishRestore(result: RestoreResult): Promise<RestoreResult> {
  const handle = await getAppLedger();
  // A Drive snapshot held after a failed upload is of the replaced ledger: never send it (R2-M1).
  driveHold.current = null;
  return afterRestore(result, {
    db: handle.db,
    bus: handle.bus,
    deviceId: handle.deviceId,
    saveKeyset,
    saveDriveState,
    publishBackupStatus,
  });
}

/**
 * Finishes a restore that was interrupted before its ledger record was appended (the rows that
 * make the restore durable are written with the replacement itself). Safe to call any time.
 */
export function finishRestoreRecords(): Promise<void> {
  // Serialised with every other backup/restore action (M12 review carry-over): it reads the head
  // of the chain and resets the Drive cursor, which must not interleave with a snapshot or restore.
  return serial(async () => {
    const { db, bus, deviceId } = await getAppLedger();
    await repairRestoreRecords(db, bus, {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId,
      nowMs: Date.now(),
    });
    // Whenever the key is proven after a restore (nobody can have written ops yet): reset Drive to a
    // new timeline. This covers a restore cut short before `afterRestore` ran, and a cut in the small
    // window after the record was appended. Cursor at this device's current head, fresh snapshot due.
    const head = await db
      .selectFrom('ops')
      .select((eb) => eb.fn.max('seq').as('m'))
      .where('device_id', '=', deviceId)
      .executeTakeFirst();
    saveDriveState(driveStateAtHead(Number(head?.m ?? 0)));
    driveHold.current = null;
    publishBackupStatus({ changed: Date.now(), driveLastOkMs: null, drivePending: null });
  });
}

export function restoreFromFileBytes(
  bytes: Uint8Array,
  credential: BackupCredential,
): Promise<RestoreResult> {
  return serial(async () => {
    const handle = await getAppLedger();
    const result = await restoreFromBackup({
      bytes,
      credential,
      destination: 'file',
      db: handle.db,
      makeBus: handle.reopenBus,
      deviceId: handle.deviceId,
      replayRunner: handle.replayRunner,
    });
    return finishRestore(result);
  });
}

export function restoreFromGoogleDrive(
  credential: BackupCredential,
): Promise<RestoreResult & { snapshotName: string }> {
  return serial(async () => {
    const link = loadDriveLink();
    if (!link) throw new Error('Connect Google Drive first');
    const handle = await getAppLedger();
    // No keyset yet on a fresh install: the restore reads it from the snapshot it opens.
    const transport = new GDriveTransport(new RestDriveApi(driveTokens), null);
    const result = await restoreFromDrive(transport, {
      credential,
      db: handle.db,
      makeBus: handle.reopenBus,
      deviceId: handle.deviceId,
      replayRunner: handle.replayRunner,
    });
    await finishRestore(result);
    return result;
  });
}

/** Proof that the person holds the backup key, from the ledger's restore record (ADR-011 §5). */
export async function makeAuthService(): Promise<AuthService> {
  const { db } = await getAppLedger();
  return new AuthService(db, new AttemptLimiter({ get: () => null, set: () => undefined }));
}

export async function currentContentDigest(): Promise<string> {
  const { db } = await getAppLedger();
  return dbContentDigest(db);
}
