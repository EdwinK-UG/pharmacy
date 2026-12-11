import {
  finishPendingErasures,
  generateUlid,
  readErasedPatientIds,
  rebuildProjections,
  type ReplayRunner,
  SYSTEM_PRINCIPAL_ID,
  type CommandBus,
} from '@dawa/core';
import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import {
  keysetFromOpened,
  keyringOf,
  openBackup,
  parseContainer,
  sealBackup,
  type BackupCredential,
  type BackupKeyset,
} from './container.js';
import { dataKeyCheck } from './crypto.js';
import { BackupFormatError } from './errors.js';
import {
  inventory,
  parseSegmentFileName,
  pruneDrive,
  segmentFileName,
  snapshotFileName,
  GDriveTransport,
  type DriveFile,
} from './drive.js';
import {
  recordRestore,
  replaceDatabase,
  writeRestoreRows,
  type ReplaceSummary,
  type RestoreStamp,
} from './restore.js';
import {
  applySegments,
  buildSegment,
  parseSegment,
  type SegmentApplyReport,
  type SegmentPayload,
} from './segments.js';
import { createSnapshot, parseSnapshot, type SnapshotMeta } from './snapshot.js';

type Runner = Kysely<LedgerDatabase>;

export interface BackupEnv {
  db: Runner;
  bus: CommandBus;
  deviceId: string;
  keyset: BackupKeyset;
  /** Who is recorded as having taken the backup: the signed-in user, or the system principal. */
  actorUserId: string;
  tenantId?: string;
  branchId?: string;
  nowMs?: number;
  verifiedLicenceId?: string | null;
  /** A test build's stamp (ADR-016): written into the backup and shown in its file name. */
  testStamp?: string | null;
}

const ids = (env: BackupEnv) => ({
  tenantId: env.tenantId ?? 'ten-local',
  branchId: env.branchId ?? 'br-main',
});

export interface TakenBackup {
  bytes: Uint8Array;
  fileName: string;
  meta: SnapshotMeta;
}

interface SealedSnapshot extends TakenBackup {
  backupId: string;
  takenAtMs: number;
}

/** Dumps the whole database (one transaction: it holds the connection) and seals it. */
async function takeSnapshot(
  env: BackupEnv,
  destination: 'file' | 'gdrive',
): Promise<SealedSnapshot> {
  const nowMs = env.nowMs ?? Date.now();
  const backupId = `bk-${generateUlid(nowMs)}`;
  const snap = await createSnapshot(env.db, {
    deviceId: env.deviceId,
    nowMs,
    backupId,
    verifiedLicenceId: env.verifiedLicenceId ?? null,
    testStamp: env.testStamp ?? null,
  });
  const bytes = await sealBackup({
    kind: 'snapshot',
    keyset: env.keyset,
    plaintext: snap.plaintext,
    nowMs,
    watermark: snap.meta.export.watermark.tag,
  });
  const stamp = snap.meta.createdAt;
  const testPrefix = env.testStamp ? 'TEST-' : '';
  const fileName =
    destination === 'gdrive'
      ? snapshotFileName(stamp, backupId, Boolean(env.testStamp))
      : `${testPrefix}dawa-backup-${stamp.slice(0, 10)}-${stamp.slice(11, 16).replace(':', '')}.dawabak`;
  return { bytes, fileName, meta: snap.meta, backupId, takenAtMs: nowMs };
}

/**
 * Records `backup.completed` for a snapshot. Its time is the snapshot's own (the data the backup
 * holds), so "last backup" and the overdue alert never claim more than the file contains.
 */
async function recordBackup(
  env: BackupEnv,
  destination: 'file' | 'gdrive',
  taken: SealedSnapshot,
  nowMs: number,
): Promise<void> {
  await env.bus.dispatch(
    {
      type: 'backup.completed',
      payload: {
        backupId: taken.backupId,
        destination,
        at: taken.meta.createdAt,
        bytes: taken.bytes.length,
        opCount: taken.meta.opCount,
        contentDigest: taken.meta.contentDigest as `sha256:${string}`,
      },
    },
    {
      ...ids(env),
      deviceId: env.deviceId,
      actorUserId: env.actorUserId,
      nowMs: Math.max(nowMs, taken.takenAtMs) + 1,
    },
  );
}

/**
 * A full encrypted backup as a file. Works with no internet. The "last backup" status and the
 * overdue alert are updated by `backup.completed`, written once the file is sealed (the caller
 * then hands the bytes to the person to save).
 */
export async function createFileBackup(env: BackupEnv): Promise<TakenBackup> {
  const taken = await takeSnapshot(env, 'file');
  await recordBackup(env, 'file', taken, taken.takenAtMs);
  return { bytes: taken.bytes, fileName: taken.fileName, meta: taken.meta };
}

// ---- restore ---------------------------------------------------------------------------------

export interface RestoreInput {
  bytes: Uint8Array;
  credential: BackupCredential;
  destination: 'file' | 'gdrive';
  db: Runner;
  /** Opens a fresh command bus on the restored database (its clock and chain heads re-read). */
  makeBus: () => Promise<CommandBus>;
  deviceId: string;
  tenantId?: string;
  branchId?: string;
  nowMs?: number;
  /**
   * Replays where the database lives (the PWA's SQLite worker, R1-P2 (d)): the rebuild of an older
   * backup or after Drive segments is then one message to the worker, not one per statement.
   */
  replayRunner?: ReplayRunner | null;
  /** Op segments newer than the snapshot (Drive), chosen after the snapshot manifest is known. */
  segmentsFor?: (
    meta: SnapshotMeta,
    dataKey: Uint8Array,
  ) => Promise<{ name: string; payload: SegmentPayload }[]>;
}

export interface RestoreResult {
  restoreId: string;
  meta: SnapshotMeta;
  summary: ReplaceSummary;
  segments: SegmentApplyReport | null;
  /** The keys this PC should keep so it carries on backing up under the same passphrase. */
  keyset: BackupKeyset;
  /** Owners who now need a new PIN and password (credentials are never in a backup). */
  ownerIds: string[];
  /** Short references (P-XXXXX, never names) of the patients erased again because the backup was older than their erasure. */
  reappliedErasures: string[];
  /** Set when an owed erasure could not be applied (it is retried later); shown as a warning, never a failure. */
  erasureWarning: string | null;
}

export async function restoreFromBackup(input: RestoreInput): Promise<RestoreResult> {
  const nowMs = input.nowMs ?? Date.now();
  const opened = await openBackup(input.bytes, input.credential);
  if (opened.header.kind !== 'snapshot') {
    throw new BackupFormatError(
      'This file holds only recent changes. Choose a full backup to restore',
    );
  }
  const snap = parseSnapshot(opened.plaintext);
  const restoreId = `rs-${generateUlid(nowMs)}`;
  const keyring = keyringOf(opened.header);
  const keyCheck = dataKeyCheck(opened.dataKey);
  // Erasures made on this PC must survive a backup that is older than them (ADR-024 section 6).
  const carriedErasures = await readErasedPatientIds(input.db);
  const summary = await replaceDatabase(
    input.db,
    snap,
    {
      restoreId,
      restoredAtMs: nowMs,
      destination: input.destination,
      keyCheck,
      keyring,
      carriedErasures,
    },
    { replayRunner: input.replayRunner ?? null },
  );
  const bus = await input.makeBus();
  const segs = input.segmentsFor ? await input.segmentsFor(snap.meta, opened.dataKey) : [];
  const segmentReport = segs.length > 0 ? await applySegments(bus, segs, nowMs, restoreId) : null;
  if (segmentReport && segmentReport.opsInserted > 0) {
    // Segments of several devices were applied device by device. Projections must reflect the
    // ledger's own order (hlc, id), so re-derive them before the restore is recorded. The rebuild
    // empties the restore's record rows: write them again inside its transaction.
    const stamp: RestoreStamp = {
      restoreId,
      restoredAtMs: nowMs,
      destination: input.destination,
      keyCheck,
      keyring,
      carriedErasures,
    };
    await rebuildProjections(
      input.db,
      (trx) => writeRestoreRows(trx, snap.meta, stamp, segmentReport.redactedOps),
      { runner: input.replayRunner ?? null },
    );
  }
  await recordRestore(input.db, bus, {
    restoreId,
    meta: snap.meta,
    destination: input.destination,
    keyCheck,
    keyring,
    redactedOps: { ...snap.meta.redactedOps, ...(segmentReport?.redactedOps ?? {}) },
    tenantId: input.tenantId ?? 'ten-local',
    branchId: input.branchId ?? 'br-main',
    deviceId: input.deviceId,
    nowMs: nowMs + 1,
  });
  // A carried erasure that cannot be applied must not stop the owner proving the backup key and
  // signing in again: it stays recorded as owed and is shown as a warning (and retried each time the
  // app starts, and from the Patients screen).
  const erasures = await finishPendingErasures(input.db, bus, {
    tenantId: input.tenantId ?? 'ten-local',
    branchId: input.branchId ?? 'br-main',
    deviceId: input.deviceId,
    nowMs: nowMs + 2,
  });
  const reappliedErasures = erasures.reapplied;
  const erasureWarning =
    erasures.failed.length > 0
      ? `${String(erasures.failed.length)} patient${erasures.failed.length === 1 ? '' : 's'} erased on this computer (${erasures.failed.join(', ')}) could not be erased again, so ${erasures.failed.length === 1 ? 'their' : 'their'} details are back for now. It is retried every time the app starts; you can also retry from the Patients screen.`
      : null;
  const owners = await sql<{ id: string }>`
    SELECT id FROM users WHERE role = 'owner' AND active = 1 ORDER BY display_name
  `.execute(input.db);
  return {
    restoreId,
    meta: snap.meta,
    summary,
    segments: segmentReport,
    keyset: keysetFromOpened(opened, nowMs),
    ownerIds: owners.rows.map((r) => r.id),
    reappliedErasures,
    erasureWarning,
  };
}

// ---- Google Drive ----------------------------------------------------------------------------

/** What the app remembers between Drive runs. Device-local: it is not ledger data. */
export interface DriveState {
  lastSnapshotAtMs: number | null;
  /** Highest seq of THIS device's ops already in Drive (in a snapshot or a segment). */
  uploadedSeq: number;
  lastSegmentAtMs: number | null;
  lastOkAtMs: number | null;
  /** What went wrong last, in plain words; kept while a snapshot is still owed. */
  lastError: string | null;
  /** Snapshot attempts that failed in a row (0 once one is in Drive). */
  snapshotFailures: number;
  /** After a failed snapshot, no new attempt before this time (5 minutes, doubling to 2 hours). */
  snapshotRetryAtMs: number | null;
  /** The backup id of a sealed snapshot whose upload failed, kept (in memory) to be sent again. */
  pendingSnapshotId: string | null;
}

export const EMPTY_DRIVE_STATE: DriveState = {
  lastSnapshotAtMs: null,
  uploadedSeq: 0,
  lastSegmentAtMs: null,
  lastOkAtMs: null,
  lastError: null,
  snapshotFailures: 0,
  snapshotRetryAtMs: null,
  pendingSnapshotId: null,
};

/**
 * Drive bookkeeping after a restore. What Drive holds belongs to the timeline BEFORE the restore:
 * this device's cursor goes back to the restored head and the next pass takes a fresh snapshot,
 * so the new timeline's ops are sent (a segment chains onto a snapshot of the same timeline) and
 * a Drive restore never starts from the pre-restore snapshot.
 */
export function driveStateAfterRestore(meta: SnapshotMeta, deviceId: string): DriveState {
  const head = meta.chainHeads.find((h) => h.deviceId === deviceId);
  return driveStateAtHead(head?.seq ?? 0);
}

/**
 * Drive bookkeeping that starts a new timeline from this device's current head. It forgets any
 * held snapshot and back-off: a snapshot taken before is never sent for the new timeline.
 */
export function driveStateAtHead(headSeq: number): DriveState {
  return { ...EMPTY_DRIVE_STATE, uploadedSeq: headSeq, lastSnapshotAtMs: null };
}

const SNAPSHOT_RETRY_FIRST_MS = 5 * 60_000;
const SNAPSHOT_RETRY_MAX_MS = 2 * 3_600_000;

/** How long to wait after the n-th failed snapshot in a row: 5 minutes, doubling, at most 2 hours. */
export function snapshotRetryDelayMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(SNAPSHOT_RETRY_MAX_MS, SNAPSHOT_RETRY_FIRST_MS * 2 ** Math.min(failures - 1, 16));
}

/**
 * A sealed snapshot whose upload failed. The next attempt sends these same bytes instead of
 * reading the whole database again (the dump holds the only database connection for seconds).
 */
export interface HeldSnapshot {
  backupId: string;
  deviceId: string;
  /** The public parts of the keys that sealed it: it is never sent once the keys have changed. */
  sealedWith: string;
  takenAtMs: number;
  fileName: string;
  bytes: Uint8Array;
  meta: SnapshotMeta;
}

/** Where the caller keeps a held snapshot between passes. In memory: it is never written to disk. */
export interface SnapshotHold {
  current: HeldSnapshot | null;
}

/** Identifies the keys a container is sealed under, from what its header shows anyway. */
function keysMark(keyset: BackupKeyset): string {
  return `${keyset.rkid}:${keyset.wraps.passphrase.ct}:${keyset.wraps.recovery.ct}`;
}

export interface DriveCycleOptions {
  segmentMinutes: number;
  snapshotHours: number;
  /** Take a snapshot / push a segment now, whatever the schedule (or the back-off) says. */
  force?: 'snapshot' | 'segment';
  /** Keeps the sealed snapshot of a failed upload so the next attempt only re-sends it. */
  hold?: SnapshotHold;
  /**
   * Called with the state each time it moves on (after each upload, and with the back-off before
   * a failure is thrown), so what did go up and the back-off survive a pass that fails.
   */
  onState?: (state: DriveState) => void;
}

export interface DriveCycleResult {
  snapshot: boolean;
  segments: number;
  /** Ops waiting to go up (0 after a clean run). */
  pendingOps: number;
  state: DriveState;
}

async function headSeq(db: Runner, deviceId: string): Promise<number> {
  const r = await db
    .selectFrom('ops')
    .select((eb) => eb.fn.max('seq').as('m'))
    .where('device_id', '=', deviceId)
    .executeTakeFirst();
  return Number(r?.m ?? 0);
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Offline or signed out: nothing else can go up in this pass either. */
const isUnreachable = (err: unknown): boolean =>
  err instanceof Error && (err.name === 'DriveNetworkError' || err.name === 'DriveAuthError');

/**
 * One pass of Drive backup. Safe to call at any time (every minute, from the scheduler):
 *
 *  1. Nothing due: returns at once, without touching the network.
 *  2. A cheap probe (an access token and the folder lookup). Offline or signed out of Google, it
 *     throws `DriveNetworkError` / `DriveAuthError` before the database is read: the work stays
 *     queued and the next pass simply tries again.
 *  3. The op segments written since the last upload go up first, whatever happens to the
 *     snapshot: the day's sales reach Drive even while a snapshot cannot.
 *  4. The daily snapshot. A failed upload keeps the sealed bytes (`hold`) and backs off (5
 *     minutes, doubling to 2 hours); later attempts re-send those bytes instead of dumping the
 *     whole ledger again, which would hold the only database connection for seconds each time.
 *     The error stays in `lastError` until a snapshot is in Drive.
 *  5. After a snapshot, the segments that continue it (from ITS head).
 *
 * The first snapshot of a timeline (a new setup, or just after a restore) goes before any segment:
 * segments chain onto a snapshot of the same timeline. Everything uploaded is sealed first.
 */
export async function runDriveCycle(
  env: BackupEnv,
  transport: GDriveTransport,
  state: DriveState,
  options: DriveCycleOptions,
): Promise<DriveCycleResult> {
  const nowMs = env.nowMs ?? Date.now();
  let next: DriveState = { ...EMPTY_DRIVE_STATE, ...state };
  const save = (patch: Partial<DriveState>): void => {
    next = { ...next, ...patch };
    options.onState?.(next);
  };
  const fail = (err: unknown): unknown => {
    save({ lastError: messageOf(err) });
    return err;
  };
  let snapshot = false;
  let segments = 0;

  const snapshotMs = options.snapshotHours * 3_600_000;
  const sealedWith = keysMark(env.keyset);
  const hold = options.hold;
  // A held snapshot is only sent for the pass that made it: same device, same keys, same timeline
  // (a restore resets the state, which forgets it), and while it is younger than a snapshot period.
  let held = hold?.current ?? null;
  if (
    held &&
    (options.force === 'snapshot' ||
      held.backupId !== next.pendingSnapshotId ||
      held.deviceId !== env.deviceId ||
      held.sealedWith !== sealedWith ||
      nowMs - held.takenAtMs >= snapshotMs)
  ) {
    held = null;
  }
  if (hold && !held) hold.current = null;
  if (!held && next.pendingSnapshotId !== null) next = { ...next, pendingSnapshotId: null };

  // A snapshot of this timeline is in Drive, so segments have something to chain onto.
  const inTimeline = next.lastSnapshotAtMs !== null;
  const snapshotDue =
    options.force === 'snapshot' ||
    next.lastSnapshotAtMs === null ||
    nowMs - next.lastSnapshotAtMs >= snapshotMs;
  const snapshotNow =
    snapshotDue &&
    (options.force === 'snapshot' ||
      next.snapshotRetryAtMs === null ||
      nowMs >= next.snapshotRetryAtMs);
  const segmentDue =
    options.force === 'segment' ||
    next.lastSegmentAtMs === null ||
    nowMs - next.lastSegmentAtMs >= options.segmentMinutes * 60_000;
  const waiting = (await headSeq(env.db, env.deviceId)) - next.uploadedSeq;
  const segmentsFirst = inTimeline && (segmentDue || snapshotNow) && waiting > 0;

  if (!segmentsFirst && !snapshotNow) {
    // Nothing to send (or the snapshot waits out its back-off): no network, no database dump.
    if (segmentDue && inTimeline) next = { ...next, lastSegmentAtMs: nowMs };
    return { snapshot, segments, pendingOps: Math.max(0, waiting), state: next };
  }

  try {
    await transport.probe();
  } catch (err) {
    throw fail(err);
  }

  /** Sends this device's ops after `uploadedSeq`, as many segments as needed. */
  const sendSegments = async (): Promise<void> => {
    for (let guard = 0; guard < 50; guard += 1) {
      const built = await buildSegment(env.db, env.deviceId, next.uploadedSeq, nowMs);
      if (!built) break;
      const sealed = await sealBackup({
        kind: 'segment',
        keyset: env.keyset,
        plaintext: built.plaintext,
        nowMs,
      });
      await transport.putSealed(
        segmentFileName(env.deviceId, built.payload.fromSeq, built.payload.toSeq),
        sealed,
      );
      segments += 1;
      save({
        uploadedSeq: built.payload.toSeq,
        lastSegmentAtMs: nowMs,
        lastOkAtMs: nowMs,
        // A snapshot that is still owed keeps its error on show.
        lastError: next.snapshotFailures > 0 ? next.lastError : null,
      });
    }
    next = { ...next, lastSegmentAtMs: nowMs };
  };

  let segmentError: unknown = null;
  if (segmentsFirst) {
    try {
      await sendSegments();
    } catch (err) {
      // Offline or signed out since the probe: the snapshot could not go either.
      if (isUnreachable(err)) throw fail(err);
      segmentError = err;
    }
  }

  if (snapshotNow) {
    let taken: HeldSnapshot | undefined;
    try {
      if (held) {
        taken = held;
      } else {
        const fresh = await takeSnapshot(env, 'gdrive');
        taken = { ...fresh, deviceId: env.deviceId, sealedWith };
        if (hold) {
          hold.current = taken;
          save({ pendingSnapshotId: taken.backupId });
        }
      }
      await transport.putSealed(taken.fileName, taken.bytes);
    } catch (err) {
      const failures = next.snapshotFailures + 1;
      // The upload may have reached Drive although we saw an error (the reply was lost). A restore
      // from that copy only takes segments written after it, so the ops since its head must go up
      // again: move the cursor back to the snapshot's head, as a success does.
      const heldHead = taken?.meta.chainHeads.find((h) => h.deviceId === env.deviceId)?.seq;
      save({
        snapshotFailures: failures,
        snapshotRetryAtMs: nowMs + snapshotRetryDelayMs(failures),
        lastError: messageOf(err),
        ...(heldHead !== undefined && next.uploadedSeq > heldHead ? { uploadedSeq: heldHead } : {}),
      });
      throw err;
    }
    const head = taken.meta.chainHeads.find((h) => h.deviceId === env.deviceId);
    if (hold) hold.current = null;
    // The snapshot is the new base: segments continue from ITS head. Ops written after it was taken
    // (sent already while it was held) go up again after it, so a restore from it finds them.
    save({
      lastSnapshotAtMs: taken.takenAtMs,
      uploadedSeq: head?.seq ?? 0,
      lastOkAtMs: nowMs,
      lastError: null,
      snapshotFailures: 0,
      snapshotRetryAtMs: null,
      pendingSnapshotId: null,
    });
    snapshot = true;
    // Recorded after the upload succeeded, so "last backup" never claims what Drive lacks.
    await recordBackup(env, 'gdrive', taken, nowMs);
    try {
      await pruneDrive(transport);
    } catch {
      // Pruning is housekeeping; an error here must not fail a good backup.
    }
    try {
      await sendSegments();
    } catch (err) {
      throw fail(err);
    }
  } else if (segmentError) {
    throw fail(segmentError);
  }

  const pendingOps = Math.max(0, (await headSeq(env.db, env.deviceId)) - next.uploadedSeq);
  return { snapshot, segments, pendingOps, state: next };
}

export interface DriveRestorePlan {
  snapshot: DriveFile;
  segmentFiles: DriveFile[];
}

/** The newest snapshot, plus the segments that continue it, from what Drive holds. */
export async function planDriveRestore(transport: GDriveTransport): Promise<DriveRestorePlan[]> {
  const inv = await inventory(transport);
  // Newest first. A later one is tried only when the earlier fails to open.
  return inv.snapshots.map((snapshot) => ({
    snapshot,
    segmentFiles: inv.segments
      .filter((s) => s.file.createdTime >= snapshot.createdTime)
      .map((s) => s.file),
  }));
}

/**
 * Restores from Drive: the newest snapshot that opens, then the segments written after it.
 * Segments are downloaded and opened here; the ones that do not continue the snapshot's chain
 * are skipped by `applySegments`.
 */
export async function restoreFromDrive(
  transport: GDriveTransport,
  base: Omit<RestoreInput, 'bytes' | 'destination' | 'segmentsFor'>,
): Promise<RestoreResult & { snapshotName: string }> {
  const plans = await planDriveRestore(transport);
  if (plans.length === 0) {
    throw new BackupFormatError('No backup was found in this Google account (for this app)');
  }
  let lastError: unknown = null;
  for (const plan of plans) {
    let bytes: Uint8Array;
    try {
      bytes = await transport.getFile(plan.snapshot);
      // A file that is not even a container is skipped; a wrong key is reported by the restore.
      parseContainer(bytes);
    } catch (err) {
      lastError = err;
      continue;
    }
    try {
      const result = await restoreFromBackup({
        ...base,
        bytes,
        destination: 'gdrive',
        segmentsFor: async (meta, dataKey) => {
          const out: { name: string; payload: SegmentPayload }[] = [];
          for (const f of plan.segmentFiles) {
            const parsed = parseSegmentFileName(f.name);
            const head = meta.chainHeads.find((h) => h.deviceId === parsed?.deviceId);
            if (!parsed || (head && parsed.toSeq <= head.seq)) continue;
            try {
              const o = await openBackup(await transport.getFile(f), { dataKey });
              out.push({ name: f.name, payload: parseSegment(o.plaintext) });
            } catch {
              // An unreadable segment ends the usable chain; applySegments reports it.
              break;
            }
          }
          return out;
        },
      });
      return { ...result, snapshotName: plan.snapshot.name };
    } catch (err) {
      // A wrong passphrase would fail every snapshot the same way: stop at once.
      if (err instanceof Error && err.name === 'WrongKeyError') throw err;
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('No backup in Drive could be restored');
}

export { SYSTEM_PRINCIPAL_ID };
