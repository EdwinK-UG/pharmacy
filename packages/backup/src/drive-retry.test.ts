import { CommandBus, verifyLedgerIntegrity } from '@dawa/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBackupKeys } from './container.js';
import {
  DriveApiError,
  DriveAuthError,
  DriveNetworkError,
  GDriveTransport,
  inventory,
  isSnapshotName,
  MemoryDriveApi,
  RestDriveApi,
  type DriveApi,
  type DriveFile,
} from './drive.js';
import {
  driveStateAtHead,
  EMPTY_DRIVE_STATE,
  restoreFromDrive,
  runDriveCycle,
  snapshotRetryDelayMs,
  type BackupEnv,
  type DriveCycleOptions,
  type DriveState,
  type SnapshotHold,
} from './service.js';
import { CHEAP_KDF, newLedger, populate, type Ledger } from './testkit.js';

/**
 * R2-M1: a Drive snapshot whose upload keeps failing must not re-read the whole ledger every
 * minute (the single database connection is held for the whole dump, so the till freezes), and
 * must not hold back the small op segments.
 */

// Counts whole-database dumps: each one holds the only connection for seconds on a real ledger.
const dumps = vi.hoisted(() => ({ n: 0 }));
vi.mock('./snapshot.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('./snapshot.js')>();
  return {
    ...mod,
    createSnapshot: (...args: Parameters<typeof mod.createSnapshot>) => {
      dumps.n += 1;
      return mod.createSnapshot(...args);
    },
  };
});

const PASS = 'a long backup passphrase';
const MIN = 60_000;
const HOUR = 60 * MIN;
const OPTS = { segmentMinutes: 15, snapshotHours: 24 };

const open: Ledger[] = [];
beforeEach(() => {
  dumps.n = 0;
});
afterEach(async () => {
  while (open.length) await open.pop()?.close();
});

/** An in-memory Drive that can be made to fail the way the real one does. */
class FlakyDrive implements DriveApi {
  readonly inner: MemoryDriveApi;
  offline = false;
  /** Which uploads get a server error: none, every one, or only snapshots (the big file). */
  failUploads: 'none' | 'all' | 'snapshots' = 'none';
  /** Snapshot uploads that Drive stores, but whose reply is lost (the app sees a network error). */
  loseSnapshotReplies = false;
  readonly uploads: { name: string; ok: boolean }[] = [];

  constructor(clock: () => number) {
    this.inner = new MemoryDriveApi(clock);
  }
  private net(): void {
    if (this.offline) throw new DriveNetworkError();
  }
  async ensureFolder(name: string): Promise<string> {
    this.net();
    return this.inner.ensureFolder(name);
  }
  async list(folderId: string): Promise<DriveFile[]> {
    this.net();
    return this.inner.list(folderId);
  }
  async upload(folderId: string, name: string, data: Uint8Array): Promise<DriveFile> {
    this.net();
    const fail =
      this.failUploads === 'all' || (this.failUploads === 'snapshots' && isSnapshotName(name));
    this.uploads.push({ name, ok: !fail });
    if (fail) throw new DriveApiError(503, 'Google Drive error 503');
    if (this.loseSnapshotReplies && isSnapshotName(name)) {
      await this.inner.upload(folderId, name, data);
      throw new DriveNetworkError();
    }
    return this.inner.upload(folderId, name, data);
  }
  async download(fileId: string): Promise<Uint8Array> {
    this.net();
    return this.inner.download(fileId);
  }
  async remove(fileId: string): Promise<void> {
    this.net();
    return this.inner.remove(fileId);
  }
}

async function world() {
  const l = await newLedger('dev-pc');
  open.push(l);
  await populate(l);
  const keys = await createBackupKeys(PASS, { cost: CHEAP_KDF });
  let clock = Date.now();
  const api = new FlakyDrive(() => clock);
  const hold: SnapshotHold = { current: null };
  const env = (nowMs: number): BackupEnv => ({
    db: l.db,
    bus: l.bus,
    deviceId: 'dev-pc',
    keyset: keys.keyset,
    actorUserId: 'system:upkeep',
    nowMs,
  });
  /**
   * One scheduler tick as the app runs it: a new transport, the state saved after each step, and
   * on a failure the state the pass left behind (with the back-off), plus the error.
   */
  const tick = async (
    state: DriveState,
    nowMs: number,
    extra: Partial<DriveCycleOptions> = {},
  ): Promise<{ state: DriveState; error: unknown; snapshot: boolean; segments: number }> => {
    clock = nowMs;
    let saved: DriveState | null = null;
    try {
      const res = await runDriveCycle(env(nowMs), new GDriveTransport(api, keys.keyset), state, {
        ...OPTS,
        hold,
        onState: (s) => {
          saved = s;
        },
        ...extra,
      });
      return { state: res.state, error: null, snapshot: res.snapshot, segments: res.segments };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        state: { ...(saved ?? state), lastError: message },
        error,
        snapshot: false,
        segments: 0,
      };
    }
  };
  const head = async () => {
    const r = await l.db
      .selectFrom('ops')
      .select((eb) => eb.fn.max('seq').as('m'))
      .where('device_id', '=', 'dev-pc')
      .executeTakeFirstOrThrow();
    return Number(r.m);
  };
  const write = async (minutes: number) => {
    await l.bus.dispatch(
      { type: 'setting.changed', payload: { key: 'security.autoLockMinutes', value: minutes } },
      l.ctx(),
    );
  };
  return { l, keys, api, hold, env, tick, head, write };
}

/** A device that already has a snapshot in Drive, whose next daily snapshot is now due. */
async function dueWorld() {
  const w = await world();
  const t0 = Date.now();
  const first = await w.tick(EMPTY_DRIVE_STATE, t0);
  expect(first.error).toBeNull();
  expect(first.snapshot).toBe(true);
  dumps.n = 0;
  w.api.uploads.length = 0;
  return { ...w, state: first.state, t1: t0 + 25 * HOUR };
}

describe('Drive snapshot retry (R2-M1)', () => {
  it('offline: nothing is read from the database, the error is kept, and nothing is lost', async () => {
    const w = await dueWorld();
    await w.write(41);
    w.api.offline = true;
    let state = w.state;
    for (let i = 0; i < 5; i += 1) {
      const r = await w.tick(state, w.t1 + i * MIN);
      expect(r.error).toBeInstanceOf(DriveNetworkError);
      expect(r.state.lastError).toMatch(/Could not reach Google Drive/);
      state = r.state;
    }
    expect(dumps.n).toBe(0);
    // Offline is not a failed snapshot: no back-off, so it goes as soon as the internet is back.
    expect(state.snapshotFailures).toBe(0);
    w.api.offline = false;
    const back = await w.tick(state, w.t1 + 5 * MIN);
    expect(back.error).toBeNull();
    expect(back.snapshot).toBe(true);
    expect(dumps.n).toBe(1);
    expect(back.state.lastError).toBeNull();
    expect(back.state.uploadedSeq).toBe(await w.head());
  });

  it('a refused Google sign-in stops before the database is read or anything is sent', async () => {
    const w = await dueWorld();
    const requests: string[] = [];
    const refused = new RestDriveApi(
      {
        getAccessToken: () => Promise.reject(new DriveAuthError('Sign in to Google Drive again')),
        invalidate: () => undefined,
      },
      (url) => {
        requests.push(url);
        return Promise.reject(new Error('not reached'));
      },
      () => Promise.resolve(),
    );
    for (let i = 0; i < 3; i += 1) {
      await expect(
        runDriveCycle(w.env(w.t1 + i * MIN), new GDriveTransport(refused, w.keys.keyset), w.state, {
          ...OPTS,
          hold: w.hold,
        }),
      ).rejects.toBeInstanceOf(DriveAuthError);
    }
    expect(dumps.n).toBe(0);
    expect(requests).toEqual([]);
  });

  it('a failing upload keeps the sealed snapshot and backs off: one dump, then the same bytes are retried', async () => {
    const w = await dueWorld();
    w.api.failUploads = 'all';
    let state = w.state;
    const attempts: number[] = [];
    for (let i = 0; i <= 40; i += 1) {
      const before = w.api.uploads.filter((u) => isSnapshotName(u.name)).length;
      const r = await w.tick(state, w.t1 + i * MIN);
      if (w.api.uploads.filter((u) => isSnapshotName(u.name)).length > before) attempts.push(i);
      // The status keeps saying what is wrong, every minute, back-off or not.
      expect(r.state.lastError).toMatch(/503/);
      state = r.state;
    }
    // One read of the ledger in 40 minutes, not 40.
    expect(dumps.n).toBe(1);
    // Tried at once, then after 5, 10 and 20 minutes.
    expect(attempts).toEqual([0, 5, 15, 35]);
    expect(state.snapshotFailures).toBe(4);
    expect(state.snapshotRetryAtMs).toBe(w.t1 + 35 * MIN + 40 * MIN);
    const heldId = w.hold.current?.backupId;
    expect(heldId).toBeTruthy();
    expect(state.pendingSnapshotId).toBe(heldId);

    // Drive works again: the held snapshot goes up as it is, without reading the ledger again.
    w.api.failUploads = 'none';
    const ok = await w.tick(state, w.t1 + 75 * MIN);
    expect(ok.error).toBeNull();
    expect(ok.snapshot).toBe(true);
    expect(dumps.n).toBe(1);
    const sent = w.api.uploads.filter((u) => u.ok && isSnapshotName(u.name));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.name).toContain((heldId ?? '').replace(/[^A-Za-z0-9]/g, '').slice(-8));
    expect(ok.state).toMatchObject({
      lastError: null,
      snapshotFailures: 0,
      snapshotRetryAtMs: null,
      pendingSnapshotId: null,
      lastSnapshotAtMs: w.t1,
    });
    expect(w.hold.current).toBeNull();
    // "Last backup" names the time of the data that is in Drive.
    const status = await w.l.db
      .selectFrom('backup_status')
      .selectAll()
      .where('destination', '=', 'gdrive')
      .executeTakeFirstOrThrow();
    expect(status.last_at).toBe(new Date(w.t1).toISOString());
  });

  it('the back-off doubles from 5 minutes up to 2 hours', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 12].map((n) => snapshotRetryDelayMs(n) / MIN)).toEqual([
      5, 10, 20, 40, 80, 120, 120, 120,
    ]);
  });

  it('segments upload before the snapshot, and keep uploading while it fails', async () => {
    const w = await dueWorld();
    w.api.failUploads = 'snapshots';
    await w.write(51);
    await w.write(52);
    const r1 = await w.tick(w.state, w.t1);
    expect(r1.error).toBeInstanceOf(DriveApiError);
    // The day's sales are in Drive even though the snapshot failed.
    expect(r1.state.uploadedSeq).toBe(await w.head());
    expect(w.api.uploads.map((u) => u.ok)).toEqual([true, false]);

    // Later, inside the back-off: new ops still go up, and the status still shows the problem.
    await w.write(53);
    const r2 = await w.tick(r1.state, w.t1 + 4 * MIN, { force: 'segment' });
    expect(r2.error).toBeNull();
    expect(r2.segments).toBe(1);
    expect(r2.state.uploadedSeq).toBe(await w.head());
    expect(r2.state.lastError).toMatch(/503/);
    expect(r2.state.snapshotFailures).toBe(1);
    expect(dumps.n).toBe(1);
  });

  it('a held snapshot sent late still restores everything: the ops since it was taken are sent again after it', async () => {
    const w = await dueWorld();
    w.api.failUploads = 'snapshots';
    await w.write(61);
    let r = await w.tick(w.state, w.t1);
    expect(r.error).toBeInstanceOf(DriveApiError);
    // Ops written after the held snapshot was taken go up as segments meanwhile.
    await w.write(62);
    r = await w.tick(r.state, w.t1 + 3 * MIN, { force: 'segment' });
    await w.write(63);
    r = await w.tick(r.state, w.t1 + 4 * MIN, { force: 'segment' });
    expect(r.state.uploadedSeq).toBe(await w.head());
    w.api.failUploads = 'none';
    r = await w.tick(r.state, w.t1 + 5 * MIN);
    expect(r.error).toBeNull();
    expect(r.snapshot).toBe(true);
    expect(dumps.n).toBe(1);
    expect(r.state.uploadedSeq).toBe(await w.head());

    const target = await newLedger('dev-new');
    open.push(target);
    const restored = await restoreFromDrive(new GDriveTransport(w.api, null), {
      credential: { passphrase: PASS },
      db: target.db,
      makeBus: () => CommandBus.open(target.db, 'dev-new', 'unenforced'),
      deviceId: 'dev-new',
    });
    const newest = (await inventory(new GDriveTransport(w.api, null))).snapshots[0];
    expect(restored.snapshotName).toBe(newest?.name);
    expect(restored.segments?.stoppedAt).toBeNull();
    const src = await w.l.db.selectFrom('ops').select('id').execute();
    const dst = await target.db
      .selectFrom('ops')
      .select('id')
      .where('type', '<>', 'ledger.restored')
      .execute();
    expect(new Set(dst.map((o) => o.id))).toEqual(new Set(src.map((o) => o.id)));
    const row = await target.db
      .selectFrom('settings')
      .selectAll()
      .where('key', '=', 'security.autoLockMinutes')
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.value_json)).toBe(63);
    expect((await verifyLedgerIntegrity(target.db)).valid).toBe(true);
  });

  it('a held snapshot that reaches Drive while the app sees an error still restores everything', async () => {
    const w = await dueWorld();
    w.api.failUploads = 'snapshots';
    await w.write(61);
    let r = await w.tick(w.state, w.t1);
    expect(r.error).toBeInstanceOf(DriveApiError);
    // Ops after the held snapshot go up as segments while it waits.
    await w.write(62);
    r = await w.tick(r.state, w.t1 + 3 * MIN, { force: 'segment' });
    await w.write(63);
    r = await w.tick(r.state, w.t1 + 4 * MIN, { force: 'segment' });
    expect(r.state.uploadedSeq).toBe(await w.head());
    // After the back-off, the held bytes are re-sent. Drive stores them, but the reply is lost
    // (e.g. the line drops after the upload).
    w.api.failUploads = 'none';
    w.api.loseSnapshotReplies = true;
    r = await w.tick(r.state, w.t1 + 10 * MIN);
    expect(r.error).toBeInstanceOf(DriveNetworkError);
    expect(dumps.n).toBe(1);
    // Then the line is fine again, but the snapshot is still in its back-off: only segments go.
    w.api.loseSnapshotReplies = false;
    await w.write(64);
    r = await w.tick(r.state, w.t1 + 12 * MIN, { force: 'segment' });
    await w.write(65);
    r = await w.tick(r.state, w.t1 + 13 * MIN, { force: 'segment' });
    expect(r.error).toBeNull();
    expect(r.state.uploadedSeq).toBe(await w.head());

    // A restore now picks the held snapshot (newest in Drive) and must still reach the last op.
    const target = await newLedger('dev-new');
    open.push(target);
    const restored = await restoreFromDrive(new GDriveTransport(w.api, null), {
      credential: { passphrase: PASS },
      db: target.db,
      makeBus: () => CommandBus.open(target.db, 'dev-new', 'unenforced'),
      deviceId: 'dev-new',
    });
    expect(restored.segments?.stoppedAt).toBeNull();
    const row = await target.db
      .selectFrom('settings')
      .selectAll()
      .where('key', '=', 'security.autoLockMinutes')
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.value_json)).toBe(65);
    const src = await w.l.db.selectFrom('ops').select('id').execute();
    const dst = await target.db
      .selectFrom('ops')
      .select('id')
      .where('type', '<>', 'ledger.restored')
      .execute();
    expect(new Set(dst.map((o) => o.id))).toEqual(new Set(src.map((o) => o.id)));
  });

  it('a held snapshot is never sent for another timeline, other keys, or once it is a day old', async () => {
    const w = await dueWorld();
    w.api.failUploads = 'all';
    const r = await w.tick(w.state, w.t1);
    expect(r.error).toBeInstanceOf(DriveApiError);
    const first = w.hold.current?.backupId;
    expect(first).toBeTruthy();
    w.api.failUploads = 'none';

    // After a restore the Drive state starts a new timeline: the held snapshot is dropped.
    const fresh = await w.tick(driveStateAtHead(await w.head()), w.t1 + 1 * MIN);
    expect(fresh.error).toBeNull();
    expect(dumps.n).toBe(2);
    const names = w.api.uploads.filter((u) => u.ok && isSnapshotName(u.name)).map((u) => u.name);
    expect(names).toHaveLength(1);
    expect(names[0]).not.toContain((first ?? '').slice(-8));

    // New keys (a new passphrase): a snapshot sealed under the old ones is not sent.
    w.api.failUploads = 'all';
    const r2 = await w.tick(fresh.state, w.t1 + 26 * HOUR);
    expect(r2.error).toBeInstanceOf(DriveApiError);
    expect(dumps.n).toBe(3);
    w.api.failUploads = 'none';
    const other = await createBackupKeys(PASS, { cost: CHEAP_KDF });
    const r3 = await runDriveCycle(
      { ...w.env(w.t1 + 27 * HOUR), keyset: other.keyset },
      new GDriveTransport(w.api, other.keyset),
      r2.state,
      { ...OPTS, hold: w.hold },
    );
    expect(r3.snapshot).toBe(true);
    expect(dumps.n).toBe(4);

    // A held snapshot older than the snapshot interval is stale: a new one is taken instead.
    w.api.failUploads = 'all';
    const r4 = await w.tick(r3.state, w.t1 + 60 * HOUR);
    expect(r4.error).toBeInstanceOf(DriveApiError);
    expect(dumps.n).toBe(5);
    w.api.failUploads = 'none';
    const r5 = await w.tick(r4.state, w.t1 + 85 * HOUR);
    expect(r5.snapshot).toBe(true);
    expect(dumps.n).toBe(6);
  });

  it('"Back up now" does not wait for the back-off and takes a fresh snapshot', async () => {
    const w = await dueWorld();
    w.api.failUploads = 'all';
    const r = await w.tick(w.state, w.t1);
    expect(r.state.snapshotRetryAtMs).toBe(w.t1 + 5 * MIN);
    w.api.failUploads = 'none';
    const now = await w.tick(r.state, w.t1 + 1 * MIN, { force: 'snapshot' });
    expect(now.error).toBeNull();
    expect(now.snapshot).toBe(true);
    expect(dumps.n).toBe(2);
    expect(now.state.snapshotFailures).toBe(0);
  });

  it('the first snapshot of a timeline still goes first (segments need a snapshot to chain onto)', async () => {
    const w = await world();
    w.api.failUploads = 'snapshots';
    const t0 = Date.now();
    const r = await w.tick(EMPTY_DRIVE_STATE, t0);
    expect(r.error).toBeInstanceOf(DriveApiError);
    expect(w.api.uploads.map((u) => isSnapshotName(u.name))).toEqual([true]);
    expect(r.state.uploadedSeq).toBe(0);
    // ...and it is not re-read every minute either.
    for (let i = 1; i <= 4; i += 1) await w.tick(r.state, t0 + i * MIN);
    expect(dumps.n).toBe(1);
  });
});
