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

async function takeSnapshot(
  env: BackupEnv,
  destination: 'file' | 'gdrive',
): Promise<TakenBackup & { recorded: () => Promise<void> }> {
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
  return {
    bytes,
    fileName,
    meta: snap.meta,
    recorded: async () => {
      await env.bus.dispatch(
        {
          type: 'backup.completed',
          payload: {
            backupId,
            destination,
            at: snap.meta.createdAt,
            bytes: bytes.length,
            opCount: snap.meta.opCount,
            contentDigest: snap.meta.contentDigest as `sha256:${string}`,
          },
        },
        {
          ...ids(env),
          deviceId: env.deviceId,
          actorUserId: env.actorUserId,
          nowMs: nowMs + 1,
        },
      );
    },
  };
}

/**
 * A full encrypted backup as a file. Works with no internet. The "last backup" status and the
 * overdue alert are updated by `backup.completed`, written once the file is sealed (the caller
 * then hands the bytes to the person to save).
 */
export async function createFileBackup(env: BackupEnv): Promise<TakenBackup> {
  const taken = await takeSnapshot(env, 'file');
  await taken.recorded();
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
  lastError: string | null;
}

export const EMPTY_DRIVE_STATE: DriveState = {
  lastSnapshotAtMs: null,
  uploadedSeq: 0,
  lastSegmentAtMs: null,
  lastOkAtMs: null,
  lastError: null,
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

/** Drive bookkeeping that starts a new timeline from this device's current head. */
export function driveStateAtHead(headSeq: number): DriveState {
  return { ...EMPTY_DRIVE_STATE, uploadedSeq: headSeq, lastSnapshotAtMs: null };
}

export interface DriveCycleOptions {
  segmentMinutes: number;
  snapshotHours: number;
  /** Take a snapshot / push a segment now, whatever the schedule says. */
  force?: 'snapshot' | 'segment';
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

/**
 * One pass of Drive backup: a daily snapshot when due, otherwise an encrypted segment of the
 * ops written since the last upload. Safe to call at any time; offline it throws
 * `DriveNetworkError` and leaves the state untouched, so the same work is simply done on the
 * next pass (uploads queue until the PC is online). Everything uploaded is sealed first.
 */
export async function runDriveCycle(
  env: BackupEnv,
  transport: GDriveTransport,
  state: DriveState,
  options: DriveCycleOptions,
): Promise<DriveCycleResult> {
  const nowMs = env.nowMs ?? Date.now();
  let next: DriveState = { ...state };
  let snapshot = false;
  let segments = 0;

  const snapshotDue =
    options.force === 'snapshot' ||
    next.lastSnapshotAtMs === null ||
    nowMs - next.lastSnapshotAtMs >= options.snapshotHours * 3_600_000;

  if (snapshotDue) {
    const taken = await takeSnapshot(env, 'gdrive');
    await transport.putSealed(taken.fileName, taken.bytes);
    const head = taken.meta.chainHeads.find((h) => h.deviceId === env.deviceId);
    next = {
      ...next,
      lastSnapshotAtMs: nowMs,
      uploadedSeq: Math.max(next.uploadedSeq, head?.seq ?? 0),
      lastOkAtMs: nowMs,
      lastError: null,
    };
    snapshot = true;
    // Recorded after the upload succeeded, so "last backup" never claims what Drive lacks.
    await taken.recorded();
    try {
      await pruneDrive(transport);
    } catch {
      // Pruning is housekeeping; an error here must not fail a good backup.
    }
  }

  const segmentDue =
    options.force === 'segment' ||
    next.lastSegmentAtMs === null ||
    nowMs - next.lastSegmentAtMs >= options.segmentMinutes * 60_000;
  if (segmentDue || snapshot) {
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
      next = {
        ...next,
        uploadedSeq: built.payload.toSeq,
        lastSegmentAtMs: nowMs,
        lastOkAtMs: nowMs,
        lastError: null,
      };
      segments += 1;
    }
    next = { ...next, lastSegmentAtMs: nowMs };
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
