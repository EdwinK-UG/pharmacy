#!/usr/bin/env node
/**
 * R2-M1: how long Drive backup holds the single database connection per scheduler tick while
 * uploads keep failing (native SQLite, no CPU throttle; the browser is several times slower).
 *
 *   node scripts/generate-demo-db.mjs tmp/dawa-demo-2k.sqlite3
 *   node scripts/bench-drive-backup-hold.mjs tmp/dawa-demo-2k.sqlite3 [--ticks 10]
 *
 * The daily snapshot is due (the last one was 25 h ago) and some ops wait to go up as a segment.
 * Each scenario runs `--ticks` scheduler ticks one simulated minute apart, the way the app does
 * (state saved after each pass, a new transport each pass), through the real REST adapter with a
 * fake `fetch`:
 *   offline  every request fails as if there were no internet (MiFi without a bundle)
 *   revoked  Google refuses the refresh token (the owner removed the app's access)
 *   5xx      Google answers lookups but every upload gets 503
 *   snap-5xx only the big snapshot upload gets 503; small segment uploads work
 *
 * "Hold" is the time the connection is taken: a transaction from BEGIN to COMMIT/ROLLBACK, or a
 * single statement outside one. Nothing is written to the database file in a failing pass.
 */
import { CommandBus } from '../packages/core/dist/index.js';
import { createDawaDb } from '../packages/db/dist/index.js';
import { NodeSqliteExecutor } from '../packages/db/dist/node-executor.js';
import {
  createBackupKeys,
  DriveAuthError,
  EMPTY_DRIVE_STATE,
  GDriveTransport,
  RestDriveApi,
  runDriveCycle,
} from '../packages/backup/dist/index.js';

const path = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 'tmp/dawa-demo-2k.sqlite3';
const ticksIdx = process.argv.indexOf('--ticks');
const TICKS = ticksIdx > 0 ? Number(process.argv[ticksIdx + 1]) : 10;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Wraps the executor and records every period the connection is held. */
class TimingExecutor {
  constructor(inner) {
    this.inner = inner;
    this.dialectKind = inner.dialectKind;
    this.holds = [];
    this.txStart = null;
  }
  async execute(sql, params) {
    if (this.txStart !== null) return this.inner.execute(sql, params);
    const t = performance.now();
    try {
      return await this.inner.execute(sql, params);
    } finally {
      this.holds.push(performance.now() - t);
    }
  }
  async beginTransaction() {
    this.txStart = performance.now();
    await this.inner.beginTransaction();
  }
  async commitTransaction() {
    try {
      await this.inner.commitTransaction();
    } finally {
      this.endTx();
    }
  }
  async rollbackTransaction() {
    try {
      await this.inner.rollbackTransaction();
    } finally {
      this.endTx();
    }
  }
  endTx() {
    if (this.txStart !== null) this.holds.push(performance.now() - this.txStart);
    this.txStart = null;
  }
  getPragmaStatus() {
    return this.inner.getPragmaStatus();
  }
  close() {
    return this.inner.close();
  }
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const uploads = { segments: 0 };
const tokens = { getAccessToken: () => Promise.resolve('tok'), invalidate: () => undefined };
const SCENARIOS = {
  offline: {
    tokens,
    fetch: () => Promise.reject(new TypeError('Failed to fetch')),
  },
  revoked: {
    tokens: {
      getAccessToken: () => Promise.reject(new DriveAuthError('Google refused the sign-in')),
      invalidate: () => undefined,
    },
    fetch: () => Promise.reject(new Error('not reached')),
  },
  '5xx': {
    tokens,
    fetch: (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname.startsWith('/upload/')) return Promise.resolve(json({}, 503));
      if ((init.method ?? 'GET') === 'GET' && u.pathname === '/drive/v3/files') {
        return Promise.resolve(json({ files: [{ id: 'folder-1', name: 'Dawa backups' }] }));
      }
      return Promise.resolve(json({}, 503));
    },
  },
  'snap-5xx': {
    tokens,
    fetch: async (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname.startsWith('/upload/')) {
        const body = await new Response(init.body).text();
        if (body.includes('.dawabak"')) return json({}, 503);
        uploads.segments += 1;
        return json({
          id: `f${String(uploads.segments)}`,
          name: 'seg',
          createdTime: new Date().toISOString(),
        });
      }
      if ((init.method ?? 'GET') === 'GET' && u.pathname === '/drive/v3/files') {
        return json({ files: [{ id: 'folder-1', name: 'Dawa backups' }] });
      }
      return json({}, 503);
    },
  },
};

const timing = new TimingExecutor(new NodeSqliteExecutor(path));
const db = createDawaDb(timing);
const top = await db
  .selectFrom('ops')
  .select(['device_id', (eb) => eb.fn.countAll().as('n'), (eb) => eb.fn.max('seq').as('head')])
  .groupBy('device_id')
  .orderBy('n', 'desc')
  .executeTakeFirstOrThrow();
const totalOps = await db
  .selectFrom('ops')
  .select((eb) => eb.fn.countAll().as('n'))
  .executeTakeFirstOrThrow();
const deviceId = top.device_id;
const head = Number(top.head);
const bus = await CommandBus.open(db, deviceId, 'unenforced');
const keys = await createBackupKeys('a long benchmark passphrase', { cost: { m: 64, t: 1, p: 1 } });
console.log(
  `ledger ${path}: ${String(totalOps.n)} ops; device ${deviceId} head ${String(head)}; ${String(TICKS)} ticks per scenario`,
);

const results = [];
for (const [name, sc] of Object.entries(SCENARIOS)) {
  const t0 = Date.now();
  let state = {
    ...EMPTY_DRIVE_STATE,
    lastSnapshotAtMs: t0 - 25 * HOUR,
    uploadedSeq: Math.max(0, head - 300),
    lastSegmentAtMs: t0 - 20 * MINUTE,
    lastOkAtMs: t0 - 20 * MINUTE,
  };
  // What the app keeps between passes (actions.ts): the saved state and the held snapshot.
  const hold = { current: null };
  const perTick = [];
  uploads.segments = 0;
  for (let i = 0; i < TICKS; i += 1) {
    const nowMs = t0 + i * MINUTE;
    let saved = null;
    timing.holds = [];
    const transport = new GDriveTransport(
      new RestDriveApi(sc.tokens, sc.fetch, () => Promise.resolve()),
      keys.keyset,
    );
    const started = performance.now();
    let error = null;
    try {
      const res = await runDriveCycle(
        { db, bus, deviceId, keyset: keys.keyset, actorUserId: 'system:upkeep', nowMs },
        transport,
        state,
        {
          segmentMinutes: 15,
          snapshotHours: 24,
          hold,
          onState: (s) => {
            saved = s;
          },
        },
      );
      state = res.state;
    } catch (err) {
      error = err instanceof Error ? err.name : String(err);
      state = { ...(saved ?? state), lastError: err instanceof Error ? err.message : String(err) };
    }
    const holds = timing.holds;
    perTick.push({
      tick: i,
      error,
      wallMs: performance.now() - started,
      maxHoldMs: holds.length ? Math.max(...holds) : 0,
      totalHoldMs: holds.reduce((a, b) => a + b, 0),
      // A whole-ledger dump is the only hold that takes more than a few ms here.
      dumps: holds.filter((h) => h > 250).length,
    });
  }
  const sum = (k) => perTick.reduce((a, t) => a + t[k], 0);
  results.push({
    scenario: name,
    error: perTick[0]?.error,
    dumps: sum('dumps'),
    longestHoldMs: Math.round(Math.max(...perTick.map((t) => t.maxHoldMs))),
    meanHoldPerTickMs: Math.round(sum('totalHoldMs') / TICKS),
    totalHoldMs: Math.round(sum('totalHoldMs')),
    segmentsUploaded: uploads.segments,
    opsNotInDrive: head - state.uploadedSeq,
    perTickMaxHoldMs: perTick.map((t) => Math.round(t.maxHoldMs)).join(' '),
  });
}
console.table(results);
await db.destroy();
