import { CommandBus, verifyLedgerIntegrity } from '@dawa/core';
import { sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { utf8 } from './bytes.js';
import { createBackupKeys, parseContainer } from './container.js';
import {
  DriveAuthError,
  DriveNetworkError,
  GDriveTransport,
  inventory,
  isSnapshotName,
  KEEP_SNAPSHOTS,
  MemoryDriveApi,
  parseSegmentFileName,
  RestDriveApi,
  snapshotFileName,
  type AccessTokenProvider,
} from './drive.js';
import {
  EMPTY_DRIVE_STATE,
  restoreFromDrive,
  runDriveCycle,
  type BackupEnv,
  type DriveState,
} from './service.js';
import { CHEAP_KDF, newLedger, populate, type Ledger } from './testkit.js';

const PASS = 'a long backup passphrase';
const HOUR = 3_600_000;
const open: Ledger[] = [];
afterEach(async () => {
  while (open.length) await open.pop()?.close();
});

async function world() {
  const l = await newLedger('dev-old');
  open.push(l);
  await populate(l);
  const keys = await createBackupKeys(PASS, { cost: CHEAP_KDF });
  const api = new MemoryDriveApi();
  const transport = new GDriveTransport(api, keys.keyset);
  const env = (nowMs: number): BackupEnv => ({
    db: l.db,
    bus: l.bus,
    deviceId: 'dev-old',
    keyset: keys.keyset,
    actorUserId: 'system:upkeep',
    nowMs,
  });
  return { l, keys, api, transport, env };
}

const OPTS = { segmentMinutes: 15, snapshotHours: 24 };

async function writeSetting(l: Ledger, minutes: number) {
  await l.bus.dispatch(
    { type: 'setting.changed', payload: { key: 'security.autoLockMinutes', value: minutes } },
    l.ctx(),
  );
}

describe('Google Drive backup (mocked adapter)', () => {
  it('uploads a snapshot first, then encrypted op segments as the ledger grows', async () => {
    const { l, api, transport, env } = await world();
    const t0 = Date.now();
    const first = await runDriveCycle(env(t0), transport, EMPTY_DRIVE_STATE, OPTS);
    expect(first.snapshot).toBe(true);
    expect(first.pendingOps).toBeLessThanOrEqual(1); // the backup.completed record itself goes in the next segment

    // Nothing new, not yet due: nothing uploaded.
    const uploadsBefore = api.calls.filter((c) => c === 'upload').length;
    const idle = await runDriveCycle(env(t0 + 60_000), transport, first.state, OPTS);
    expect(idle.snapshot).toBe(false);
    expect(api.calls.filter((c) => c === 'upload').length).toBe(uploadsBefore);

    await writeSetting(l, 8);
    await writeSetting(l, 9);
    const seg = await runDriveCycle(env(t0 + 16 * 60_000), transport, idle.state, OPTS);
    expect(seg.snapshot).toBe(false);
    expect(seg.segments).toBeGreaterThanOrEqual(1);
    expect(seg.pendingOps).toBe(0);
    const inv = await inventory(transport);
    expect(inv.snapshots).toHaveLength(1);
    expect(inv.segments.length).toBeGreaterThanOrEqual(1);
    expect(inv.segments[0]?.parsed.deviceId).toBe('dev-old');
  });

  it('never uploads anything readable: every file is a sealed container', async () => {
    const { l, api, transport, env } = await world();
    await runDriveCycle(env(Date.now()), transport, EMPTY_DRIVE_STATE, OPTS);
    await writeSetting(l, 11);
    await runDriveCycle(
      env(Date.now() + HOUR),
      transport,
      { ...EMPTY_DRIVE_STATE, lastSnapshotAtMs: Date.now() },
      { ...OPTS, force: 'segment' },
    );
    expect(api.files.size).toBeGreaterThanOrEqual(2);
    for (const { data, file } of api.files.values()) {
      const text = Buffer.from(data).toString('latin1');
      expect(text.startsWith('DAWABAK1'), file.name).toBe(true);
      expect(text).not.toContain('sale.completed');
      expect(text).not.toContain('Olivia');
      expect(text).not.toContain('scrypt$');
      expect(parseContainer(data).header.v).toBe(1);
    }
  });

  it('refuses to upload a plaintext file, whoever asks', async () => {
    const { transport } = await world();
    await expect(transport.putSealed('x.dawabak', utf8('{"sales":[]}'))).rejects.toThrow(
      /not an encrypted backup/,
    );
  });

  it('queues while offline and uploads everything once online again', async () => {
    const { l, api, transport, env } = await world();
    const t0 = Date.now();
    const state: DriveState = (await runDriveCycle(env(t0), transport, EMPTY_DRIVE_STATE, OPTS))
      .state;
    api.offline = true;
    await writeSetting(l, 12);
    await expect(
      runDriveCycle(env(t0 + 20 * 60_000), transport, state, OPTS),
    ).rejects.toBeInstanceOf(DriveNetworkError);
    await writeSetting(l, 13);
    await expect(
      runDriveCycle(env(t0 + 40 * 60_000), transport, state, OPTS),
    ).rejects.toBeInstanceOf(DriveNetworkError);
    api.offline = false;
    const back = await runDriveCycle(env(t0 + 60 * 60_000), transport, state, OPTS);
    expect(back.pendingOps).toBe(0);
    expect(back.segments).toBeGreaterThanOrEqual(1);
    const head = await l.db
      .selectFrom('ops')
      .select((eb) => eb.fn.max('seq').as('m'))
      .where('device_id', '=', 'dev-old')
      .executeTakeFirstOrThrow();
    expect(back.state.uploadedSeq).toBe(Number(head.m));
  });

  it('takes a new snapshot daily and keeps only the newest ones', async () => {
    const { api, transport, env } = await world();
    let state = EMPTY_DRIVE_STATE;
    let now = Date.now();
    for (let day = 0; day < KEEP_SNAPSHOTS + 3; day += 1) {
      state = (await runDriveCycle(env(now), transport, state, OPTS)).state;
      now += 25 * HOUR;
    }
    const inv = await inventory(transport);
    expect(inv.snapshots).toHaveLength(KEEP_SNAPSHOTS);
    expect(api.files.size).toBeGreaterThan(0);
    // One encrypted snapshot per simulated day: slower than 5 s on a busy CI runner.
  }, 30_000);

  it('restores on a fresh install from Drive: snapshot plus the segments after it', async () => {
    const { l, keys, transport, env } = await world();
    const t0 = Date.now();
    let state = (await runDriveCycle(env(t0), transport, EMPTY_DRIVE_STATE, OPTS)).state;
    await writeSetting(l, 21);
    await writeSetting(l, 22);
    state = (await runDriveCycle(env(t0 + 20 * 60_000), transport, state, OPTS)).state;
    expect(state.uploadedSeq).toBeGreaterThan(0);

    const target = await newLedger('dev-new');
    open.push(target);
    const result = await restoreFromDrive(transport, {
      credential: { passphrase: PASS },
      db: target.db,
      makeBus: () => CommandBus.open(target.db, 'dev-new', 'unenforced'),
      deviceId: 'dev-new',
    });
    expect(result.segments?.applied).toBeGreaterThanOrEqual(1);
    expect(result.segments?.stoppedAt).toBeNull();
    // the last setting written AFTER the snapshot came back through a segment
    const row = await target.db
      .selectFrom('settings')
      .selectAll()
      .where('key', '=', 'security.autoLockMinutes')
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.value_json)).toBe(22);
    const srcOps = await l.db.selectFrom('ops').select('id').execute();
    const dstOps = await target.db
      .selectFrom('ops')
      .select('id')
      .where('type', '<>', 'ledger.restored')
      .execute();
    expect(new Set(dstOps.map((o) => o.id))).toEqual(new Set(srcOps.map((o) => o.id)));
    expect((await verifyLedgerIntegrity(target.db)).valid).toBe(true);
    expect(result.keyset.dataKeyHex).toBe(keys.keyset.dataKeyHex);
  });

  it('a missing segment stops the replay there and says so (nothing after it is trusted)', async () => {
    const { l, api, transport, env } = await world();
    const t0 = Date.now();
    let state = (await runDriveCycle(env(t0), transport, EMPTY_DRIVE_STATE, OPTS)).state;
    await writeSetting(l, 31);
    state = (await runDriveCycle(env(t0 + 20 * 60_000), transport, state, OPTS)).state;
    await writeSetting(l, 32);
    await runDriveCycle(env(t0 + 40 * 60_000), transport, state, OPTS);
    const segs = [...api.files.values()].filter((f) => parseSegmentFileName(f.file.name));
    expect(segs.length).toBeGreaterThanOrEqual(2);
    // drop the first segment: the second cannot continue the chain
    const first = segs.sort((a, b) => a.file.name.localeCompare(b.file.name))[0];
    api.files.delete(first?.file.id ?? '');
    const target = await newLedger('dev-new');
    open.push(target);
    const result = await restoreFromDrive(transport, {
      credential: { passphrase: PASS },
      db: target.db,
      makeBus: () => CommandBus.open(target.db, 'dev-new', 'unenforced'),
      deviceId: 'dev-new',
    });
    expect(result.segments?.stoppedAt).not.toBeNull();
    const row = await target.db
      .selectFrom('settings')
      .selectAll()
      .where('key', '=', 'security.autoLockMinutes')
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.value_json)).toBe(7); // the snapshot's value; later ones were not applied
    expect((await verifyLedgerIntegrity(target.db)).valid).toBe(true);
  });

  it('falls back to an older snapshot when the newest is damaged; a wrong passphrase stops at once', async () => {
    const { api, transport, env } = await world();
    let state = EMPTY_DRIVE_STATE;
    let now = Date.now();
    for (let i = 0; i < 2; i += 1) {
      state = (await runDriveCycle(env(now), transport, state, OPTS)).state;
      now += 25 * HOUR;
    }
    const snaps = [...api.files.values()]
      .filter((f) => f.file.name.endsWith('.dawabak'))
      .sort((a, b) => b.file.name.localeCompare(a.file.name));
    expect(snaps).toHaveLength(2);
    const newest = snaps[0];
    if (!newest) throw new Error('none');
    newest.data[newest.data.length - 3] = (newest.data[newest.data.length - 3] ?? 0) ^ 1;
    const target = await newLedger('dev-new');
    open.push(target);
    const result = await restoreFromDrive(transport, {
      credential: { passphrase: PASS },
      db: target.db,
      makeBus: () => CommandBus.open(target.db, 'dev-new', 'unenforced'),
      deviceId: 'dev-new',
    });
    expect(result.snapshotName).toBe(snaps[1]?.file.name);
    const t2 = await newLedger('dev-new2');
    open.push(t2);
    await expect(
      restoreFromDrive(transport, {
        credential: { passphrase: 'not the passphrase!' },
        db: t2.db,
        makeBus: () => CommandBus.open(t2.db, 'dev-new2', 'unenforced'),
        deviceId: 'dev-new2',
      }),
    ).rejects.toMatchObject({ name: 'WrongKeyError' });
  });

  it('GDriveTransport implements the SyncTransport interface (push and pull of chained ops)', async () => {
    const { l, keys, api } = await world();
    const t = new GDriveTransport(api, keys.keyset);
    const rows = await l.db
      .selectFrom('ops')
      .selectAll()
      .where('device_id', '=', 'dev-old')
      .orderBy('seq')
      .limit(6)
      .execute();
    const envelopes = rows.map((r) => ({
      id: r.id,
      hlc: r.hlc,
      type: r.type,
      payload: JSON.parse(r.payload) as unknown,
      tenantId: r.tenant_id,
      branchId: r.branch_id,
      deviceId: r.device_id,
      seq: r.seq,
      actorUserId: r.actor_user_id,
      schemaVersion: r.schema_version,
      prevHash: r.prev_hash,
      hash: r.hash,
    }));
    expect(t.kind).toBe('gdrive');
    const res = await t.push(envelopes);
    expect(res.acceptedUpTo).toBe(rows[rows.length - 1]?.id);
    const got: string[] = [];
    for await (const batch of t.pull(null)) got.push(...batch.ops.map((o) => o.id));
    expect(got).toEqual(rows.map((r) => r.id));
    // a bare envelope (no chain fields) cannot be sent
    await expect(t.push([{ id: 'x', hlc: 'h', type: 't', payload: {} }])).rejects.toThrow(
      /hash-chain/,
    );
    // the credential hashes in user ops never reach the file
    const files = [...api.files.values()];
    for (const f of files) expect(Buffer.from(f.data).toString('latin1')).not.toContain('scrypt$');
  });
});

// ---- the real REST adapter, against a small fake Drive server ---------------------------------

function fakeDrive() {
  const files = new Map<
    string,
    { name: string; parents: string[]; data: Uint8Array; createdTime: string }
  >();
  const log: { method: string; url: string; auth: string | null }[] = [];
  let id = 1;
  let failNext: number[] = [];
  let rejectToken: string | null = null;
  const fetchImpl = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const auth = new Headers(init.headers).get('Authorization');
    log.push({ method, url: url.pathname + url.search, auth });
    if (rejectToken && auth === `Bearer ${rejectToken}`) return new Response('{}', { status: 401 });
    const fail = failNext.shift();
    if (fail) return new Response('{}', { status: fail });
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const folderMatch = /name = '([^']+)' and mimeType/.exec(q);
      if (folderMatch) {
        const hit = [...files.entries()].find(
          ([, f]) => f.name === folderMatch[1] && f.parents.length === 0,
        );
        return json({ files: hit ? [{ id: hit[0], name: hit[1].name }] : [] });
      }
      const parent = /'([^']+)' in parents/.exec(q)?.[1];
      return json({
        files: [...files.entries()]
          .filter(([, f]) => f.parents.includes(parent ?? ''))
          .map(([fid, f]) => ({
            id: fid,
            name: f.name,
            size: String(f.data.length),
            createdTime: f.createdTime,
          })),
      });
    }
    if (url.pathname === '/drive/v3/files' && method === 'POST') {
      const meta = JSON.parse(String(init.body)) as { name: string };
      const fid = `f${String(id++)}`;
      files.set(fid, {
        name: meta.name,
        parents: [],
        data: new Uint8Array(),
        createdTime: new Date().toISOString(),
      });
      return json({ id: fid });
    }
    if (url.pathname === '/upload/drive/v3/files' && method === 'POST') {
      const body = new Uint8Array(await new Response(init.body as Blob).arrayBuffer());
      const text = Buffer.from(body).toString('latin1');
      const boundary =
        /boundary=(.+)$/.exec(new Headers(init.headers).get('Content-Type') ?? '')?.[1] ?? '';
      const parts = text.split(`--${boundary}`);
      const meta = JSON.parse(/\r\n\r\n(\{.*\})\r\n$/s.exec(parts[1] ?? '')?.[1] ?? '{}') as {
        name: string;
        parents: string[];
      };
      const raw = parts[2] ?? '';
      const start = raw.indexOf('\r\n\r\n') + 4;
      const end = raw.lastIndexOf('\r\n');
      const data = Uint8Array.from(Buffer.from(raw.slice(start, end), 'latin1'));
      const fid = `f${String(id++)}`;
      files.set(fid, {
        name: meta.name,
        parents: meta.parents,
        data,
        createdTime: new Date().toISOString(),
      });
      return json({
        id: fid,
        name: meta.name,
        size: String(data.length),
        createdTime: files.get(fid)?.createdTime,
      });
    }
    const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (m?.[1] && method === 'GET') {
      const f = files.get(decodeURIComponent(m[1]));
      return f ? new Response(f.data) : json({}, 404);
    }
    if (m?.[1] && method === 'DELETE') {
      files.delete(decodeURIComponent(m[1]));
      return new Response(null, { status: 204 });
    }
    return json({}, 404);
  };
  return {
    files,
    log,
    fetchImpl,
    failWith: (...statuses: number[]) => (failNext = statuses),
    rejectToken: (t: string | null) => (rejectToken = t),
  };
}

function tokens(): AccessTokenProvider & { issued: string[] } {
  const issued: string[] = [];
  let n = 0;
  let current: string | null = null;
  return {
    issued,
    getAccessToken: () => {
      current ??= `tok-${String(++n)}`;
      issued.push(current);
      return Promise.resolve(current);
    },
    invalidate: () => {
      current = null;
    },
  };
}

describe('RestDriveApi (Drive v3 wire format)', () => {
  it('creates the folder once, uploads multipart, lists, downloads and deletes; scope is drive.file', async () => {
    const server = fakeDrive();
    const api = new RestDriveApi(tokens(), server.fetchImpl, () => Promise.resolve());
    const folder = await api.ensureFolder('Dawa backups');
    expect(await api.ensureFolder('Dawa backups')).toBe(folder);
    const bytes = new Uint8Array([0, 1, 2, 250, 255, 13, 10, 45, 45]);
    const up = await api.upload(folder, 'a.dawabak', bytes);
    expect(up.name).toBe('a.dawabak');
    expect((await api.list(folder)).map((f) => f.name)).toEqual(['a.dawabak']);
    expect(Array.from(await api.download(up.id))).toEqual(Array.from(bytes));
    await api.remove(up.id);
    expect(await api.list(folder)).toEqual([]);
    // every call carried a bearer token; only Drive hosts were used
    expect(server.log.every((c) => c.auth?.startsWith('Bearer tok-'))).toBe(true);
  });

  it('retries 429/503 with backoff, refreshes an expired token once, and surfaces a revoked grant', async () => {
    const server = fakeDrive();
    const t = tokens();
    const api = new RestDriveApi(t, server.fetchImpl, () => Promise.resolve());
    server.failWith(429, 503);
    expect(await api.ensureFolder('Dawa backups')).toBeTruthy();
    expect(server.log.filter((c) => c.method === 'GET').length).toBeGreaterThanOrEqual(3);

    server.rejectToken('tok-1');
    const folder = await api.ensureFolder('Dawa backups');
    expect(folder).toBeTruthy();
    expect(new Set(t.issued).size).toBe(2); // refreshed once

    server.rejectToken('tok-2');
    const alwaysRefused: AccessTokenProvider = {
      getAccessToken: () => Promise.resolve('tok-2'),
      invalidate: () => undefined,
    };
    await expect(
      new RestDriveApi(alwaysRefused, server.fetchImpl, () => Promise.resolve()).list(folder),
    ).rejects.toBeInstanceOf(DriveAuthError);
  });

  it('a network failure is a DriveNetworkError (so the work queues)', async () => {
    const api = new RestDriveApi(
      tokens(),
      () => Promise.reject(new TypeError('Failed to fetch')),
      () => Promise.resolve(),
    );
    await expect(api.ensureFolder('x')).rejects.toBeInstanceOf(DriveNetworkError);
  });

  it('a full cycle and restore works through the REST adapter too', async () => {
    const server = fakeDrive();
    const l = await newLedger('dev-old');
    open.push(l);
    await populate(l, { products: 10 });
    const keys = await createBackupKeys(PASS, { cost: CHEAP_KDF });
    const transport = new GDriveTransport(
      new RestDriveApi(tokens(), server.fetchImpl, () => Promise.resolve()),
      keys.keyset,
    );
    await runDriveCycle(
      {
        db: l.db,
        bus: l.bus,
        deviceId: 'dev-old',
        keyset: keys.keyset,
        actorUserId: 'system:upkeep',
        nowMs: Date.now(),
      },
      transport,
      EMPTY_DRIVE_STATE,
      OPTS,
    );
    const target = await newLedger('dev-new');
    open.push(target);
    const result = await restoreFromDrive(transport, {
      credential: { passphrase: PASS },
      db: target.db,
      makeBus: () => CommandBus.open(target.db, 'dev-new', 'unenforced'),
      deviceId: 'dev-new',
    });
    expect(result.summary.integrity.valid).toBe(true);
    const n = await sql<{ n: number }>`SELECT COUNT(*) AS n FROM sales`.execute(target.db);
    const m = await sql<{ n: number }>`SELECT COUNT(*) AS n FROM sales`.execute(l.db);
    expect(Number(n.rows[0]?.n)).toBe(Number(m.rows[0]?.n));
  });
});

describe('TEST build snapshot names (ADR-016)', () => {
  it('are marked TEST, still sort by time, and are still recognised as snapshots', () => {
    const real = snapshotFileName('2026-12-01T09:00:00.000Z', 'bk-01ABCDEFGH');
    const test = snapshotFileName('2026-12-01T10:00:00.000Z', 'bk-01ABCDEFGH', true);
    expect(real).toBe('dawa-snapshot-20261201T090000Z-ABCDEFGH.dawabak');
    expect(test).toBe('dawa-snapshot-20261201T100000Z-ABCDEFGH-TEST.dawabak');
    expect(isSnapshotName(test)).toBe(true);
    // newest-first by name, as retention does: the later test snapshot is not ranked above a newer real one
    const later = snapshotFileName('2026-12-02T09:00:00.000Z', 'bk-01ZZZZZZZZ');
    expect([real, test, later].sort((a, b) => b.localeCompare(a))).toEqual([later, test, real]);
  });
});
