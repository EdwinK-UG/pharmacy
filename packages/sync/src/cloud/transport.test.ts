/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import { CommandBus, computeOpHash, OP_SCHEMA_VERSION } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { createDeviceProof, generateDeviceKeyPair, type LicenceDevice } from '@dawa/licensing';
import { describe, expect, it } from 'vitest';
import { SyncEngine } from '../engine.js';
import type { ChainedSyncOp } from '../index.js';
import { createLanTransport, lanOpRelay } from '../lan/transport.js';
import { deriveSyncKeys, newSyncKey } from './crypto.js';
import { SYNC_LICENCE_HEADER, fromB64u } from './protocol.js';
import { FakeSyncServer, TEST_TENANT, chain } from './testkit.js';
import {
  SyncBatchError,
  SyncHttpError,
  asOpRelay,
  createCloudTransport,
  memoryStateStore,
  type CloudInit,
  type CloudSyncTransport,
  type WebSocketLike,
} from './transport.js';

const devA = generateDeviceKeyPair();
const devB = generateDeviceKeyPair();
const listed = (deviceId: string, pubKey: string): LicenceDevice => ({
  deviceId,
  pubKey,
  fingerprintHash: 'a'.repeat(64),
  activatedAt: '2026-12-01T08:00:00Z',
});
const LICENCE = {
  licenceId: TEST_TENANT,
  devices: [listed('till-A', devA.publicKeyHex), listed('till-B', devB.publicKeyHex)],
};
const LICENCE_JSON = JSON.stringify({ licenceId: TEST_TENANT, note: 'made-up licence file' });
const SYNC_KEY = newSyncKey();
const E = 'e0e0e0e0e0e0e0e0';
/** A cursor of the fake relay's epoch. */
const c = (n: number) => `${E}:${String(n)}`;

async function client(
  server: FakeSyncServer,
  deviceId: 'till-A' | 'till-B',
  over: {
    state?: ReturnType<typeof memoryStateStore>;
    webSocket?: (url: string) => WebSocketLike;
    readOwnOps?: (after: number, limit: number) => Promise<ChainedSyncOp[]>;
    syncKey?: Uint8Array;
    licence?: CloudInit['licence'];
    formerDevices?: CloudInit['formerDevices'];
    removedBounds?: CloudInit['removedBounds'];
    transport?: CloudSyncTransport;
    /** Sleeps resolve at once for the first N calls, then never (stops background loops). */
    sleepsAllowed?: number;
  } = {},
): Promise<{
  t: CloudSyncTransport;
  sleeps: number[];
  state: ReturnType<typeof memoryStateStore>;
}> {
  const sleeps: number[] = [];
  const state = over.state ?? memoryStateStore();
  const t =
    over.transport ??
    createCloudTransport({
      baseUrl: 'https://sync.test',
      state,
      fetch: server.fetch,
      sleep: (ms) => {
        sleeps.push(ms);
        return sleeps.length <= (over.sleepsAllowed ?? Infinity)
          ? Promise.resolve()
          : new Promise<void>(() => undefined);
      },
      random: () => 0.5,
      autoRetry: false,
      ...(over.webSocket ? { webSocket: over.webSocket } : {}),
    });
  const keys = deviceId === 'till-A' ? devA : devB;
  await t.init({
    syncKey: over.syncKey ?? SYNC_KEY,
    licenceJson: LICENCE_JSON,
    licence: over.licence ?? LICENCE,
    ...(over.formerDevices ? { formerDevices: over.formerDevices } : {}),
    ...(over.removedBounds ? { removedBounds: over.removedBounds } : {}),
    deviceId,
    signer: (purpose, bind) =>
      Promise.resolve(
        createDeviceProof({
          deviceId,
          secretKeyHex: keys.secretKeyHex,
          licenceId: TEST_TENANT,
          purpose,
          nowMs: Date.now(),
          bind,
        }),
      ),
    ...(over.readOwnOps ? { readOwnOps: over.readOwnOps } : {}),
  });
  return { t, sleeps, state };
}

const removedB = (lastHash: string) => ({
  deviceId: 'till-B',
  pubKey: devB.publicKeyHex,
  lastSeq: 3,
  lastHash,
  removedAt: '2026-12-04T20:00:00Z',
});
const withoutB = { ...LICENCE, devices: [listed('till-A', devA.publicKeyHex)] };

async function pullAll(t: CloudSyncTransport, cursor: string | null) {
  const ops: ChainedSyncOp[] = [];
  let last = cursor;
  let pages = 0;
  for await (const page of t.pull(cursor)) {
    ops.push(...page.ops);
    last = page.cursor;
    pages++;
  }
  return { ops, cursor: last, pages };
}

describe('cloud transport against an in-memory server', () => {
  it('pushes sealed batches and another device pulls them in order', async () => {
    const server = new FakeSyncServer();
    const a = await client(server, 'till-A');
    const b = await client(server, 'till-B');
    const ops = await chain('till-A', 1, 5);
    expect(await a.t.push(ops.slice(0, 3))).toEqual({ acceptedUpTo: '3', queued: 0 });
    expect(await a.t.push(ops)).toEqual({ acceptedUpTo: '5', queued: 0 });
    expect(server.batches.map((x) => [x.f, x.to])).toEqual([
      [1, 3],
      [4, 5],
    ]);
    // Every request carries the licence and a fresh proof.
    expect(server.requests.every((r) => r.device === 'till-A')).toBe(true);
    const pulled = await pullAll(b.t, null);
    expect(pulled.ops).toEqual(ops);
    expect(pulled.cursor).toBe(c(2));
    // The puller's own batches are not sent back.
    expect((await pullAll(a.t, null)).ops).toEqual([]);
  });

  it('sends the licence as base64url and never the sync key', async () => {
    const seen: Request[] = [];
    const server = new FakeSyncServer();
    const realFetch = server.fetch;
    server.fetch = (r) => {
      seen.push(r.clone());
      return realFetch(r);
    };
    const a = await client(server, 'till-A');
    await a.t.push(await chain('till-A', 1, 1));
    const header = seen[0]?.headers.get(SYNC_LICENCE_HEADER) ?? '';
    expect(new TextDecoder().decode(fromB64u(header))).toBe(LICENCE_JSON);
    const keyHex = Array.from(SYNC_KEY, (x) => x.toString(16).padStart(2, '0')).join('');
    for (const r of seen) {
      const body = new Uint8Array(await r.arrayBuffer());
      expect(Buffer.from(body).toString('hex')).not.toContain(keyHex);
      expect([...r.headers.values()].join(' ')).not.toContain(keyHex);
    }
  });

  it('queues offline in memory only; after a restart the ledger is pushed again', async () => {
    const server = new FakeSyncServer();
    const state = memoryStateStore();
    const a = await client(server, 'till-A', { state });
    await a.t.push(await chain('till-A', 1, 2));
    server.offline = true;
    const ops = await chain('till-A', 1, 6);
    const r = await a.t.push(ops);
    expect(r).toEqual({ acceptedUpTo: '2', queued: 4 });
    expect(a.sleeps.length).toBe(4); // five attempts, backing off between them
    expect(a.sleeps[1]).toBeGreaterThan(a.sleeps[0] ?? 0);
    // Nothing of the ops is kept outside the ledger: the state holds the acked seq only.
    expect([...state.data.values()].join(' ')).not.toContain('Paracetamol');
    expect([...state.data.keys()]).toEqual([`cloud.${a.t.relayId}.ackedSeq.v2`]);
    // Back online in the same run: a flush sends the queue.
    server.offline = false;
    expect(await a.t.flush()).toEqual({ acceptedUpTo: '6', queued: 0 });
    // After a restart the app pushes from the ledger again; what the server holds is skipped.
    const again = await client(server, 'till-A', { state });
    const more = await chain('till-A', 1, 8);
    expect(await again.t.push(more)).toEqual({ acceptedUpTo: '8', queued: 0 });
    expect(server.batches.map((x) => [x.f, x.to])).toEqual([
      [1, 2],
      [3, 6],
      [7, 8],
    ]);
  });

  it('retries 503 and 429 with backoff, and gives up on refusals', async () => {
    const server = new FakeSyncServer();
    const a = await client(server, 'till-A');
    server.failNext = { status: 503, count: 2 };
    expect(await a.t.push(await chain('till-A', 1, 1))).toEqual({ acceptedUpTo: '1', queued: 0 });
    expect(a.sleeps).toHaveLength(2);
    server.failNext = { status: 401, count: 1 };
    await expect(a.t.push(await chain('till-A', 1, 2))).rejects.toBeInstanceOf(SyncHttpError);
    // Still queued, and sent on the next flush.
    expect(await a.t.flush()).toEqual({ acceptedUpTo: '2', queued: 0 });
  });

  it('takes the server high mark after a reply was lost (no duplicate, no stall)', async () => {
    const server = new FakeSyncServer();
    const a = await client(server, 'till-A');
    const ops = await chain('till-A', 1, 4);
    await a.t.push(ops.slice(0, 2));
    // Another install of the same device already sent 3-4 (or the reply never arrived).
    const other = await client(server, 'till-A');
    await other.t.push(ops);
    const r = await a.t.push(ops);
    expect(r).toEqual({ acceptedUpTo: '4', queued: 0 });
    expect(server.batches).toHaveLength(2);
  });

  it('refuses to carry on over a different chain the relay holds (a fork below the mark)', async () => {
    const server = new FakeSyncServer();
    const first = await client(server, 'till-A');
    await first.t.push(await chain('till-A', 1, 3));
    // The same device restored from an old backup wrote other ops 1-4.
    const restored = await client(server, 'till-A');
    await expect(
      restored.t.push(await chain('till-A', 1, 4, 'b'.repeat(64))),
    ).rejects.toMatchObject({ code: 'fork', high: 3 });
  });

  it('fills a gap the server reports from the ledger, or says exactly where to resume', async () => {
    const server = new FakeSyncServer();
    const ops = await chain('till-A', 1, 6);
    const noLedger = await client(server, 'till-A');
    await noLedger.t.push(ops.slice(0, 2));
    const fresh = await client(server, 'till-A');
    await expect(fresh.t.push(ops.slice(4))).rejects.toMatchObject({ code: 'seq_gap', high: 2 });
    const withLedger = await client(server, 'till-A', {
      readOwnOps: (after) => Promise.resolve(ops.filter((o) => o.seq > after)),
    });
    expect(await withLedger.t.push(ops.slice(4))).toEqual({ acceptedUpTo: '6', queued: 0 });
    expect(server.heads.get('till-A')).toBe(6);
  });

  it('pages a long history and persists the cursor only when told, never backwards', async () => {
    const server = new FakeSyncServer();
    server.pageBatches = 3;
    const a = await client(server, 'till-A');
    const ops = await chain('till-A', 1, 7);
    for (const op of ops) await a.t.push([op]);
    const b = await client(server, 'till-B');
    const pulled = await pullAll(b.t, null);
    expect(pulled.pages).toBe(3);
    expect(pulled.ops.map((o) => o.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(await b.t.savedCursor()).toBeNull();
    await b.t.commitCursor(c(7));
    await b.t.commitCursor(c(3));
    expect(await b.t.savedCursor()).toBe(c(7));
    expect((await pullAll(b.t, c(5))).ops.map((o) => o.seq)).toEqual([6, 7]);
  });

  it('keys saved state by relay, and starts over when the relay does not know the cursor', async () => {
    const server = new FakeSyncServer();
    const a = await client(server, 'till-A');
    await a.t.push(await chain('till-A', 1, 3));
    const state = memoryStateStore();
    const b = await client(server, 'till-B', { state });
    await b.t.commitCursor(c(1));
    // The same till against another server, or with another key, is another relay.
    const otherKey = await client(server, 'till-B', { state, syncKey: newSyncKey() });
    expect(otherKey.t.relayId).not.toBe(b.t.relayId);
    expect(await otherKey.t.savedCursor()).toBeNull();
    // A cursor past the head, or from another epoch (the relay was re-created): cursor_ahead.
    await expect(b.t.pullPage(c(9))).rejects.toMatchObject({ code: 'cursor_ahead' });
    await expect(b.t.pullPage('f'.repeat(16) + ':1')).rejects.toMatchObject({
      code: 'cursor_ahead',
    });
    // The iterator starts over by itself; a new epoch's cursor replaces the saved one.
    expect((await pullAll(b.t, c(9))).ops.map((o) => o.seq)).toEqual([1, 2, 3]);
    server.wipe('f1f1f1f1f1f1f1f1');
    await b.t.commitCursor('f1f1f1f1f1f1f1f1:0');
    expect(await b.t.savedCursor()).toBe('f1f1f1f1f1f1f1f1:0');
  });

  it('stops at a batch it cannot open and says which one', async () => {
    const server = new FakeSyncServer();
    const a = await client(server, 'till-A');
    await a.t.push(await chain('till-A', 1, 1));
    const ops = await chain('till-A', 1, 2);
    await a.t.push(ops);
    const stored = server.batches[1];
    if (!stored) throw new Error('no batch');
    stored.bytes[stored.bytes.length - 3] = (stored.bytes[stored.bytes.length - 3] ?? 0) ^ 1;
    const b = await client(server, 'till-B');
    const seen: number[] = [];
    try {
      for await (const page of b.t.pull(null)) seen.push(...page.ops.map((o) => o.seq));
      throw new Error('should have stopped');
    } catch (e) {
      expect(e).toBeInstanceOf(SyncBatchError);
      expect((e as SyncBatchError).reason.code).toBe('corrupt');
      expect((e as SyncBatchError).cursor).toBe(c(2));
      expect((e as SyncBatchError).before).toBe(c(1));
    }
    // A device with another sync key is told so, not "damaged".
    const wrong = await client(server, 'till-B', { syncKey: newSyncKey() });
    await expect(pullAll(wrong.t, null)).rejects.toMatchObject({ reason: { code: 'wrong_key' } });
  });

  it("a removed device's key verifies its ops only up to the signed bound (ADR-026)", async () => {
    // The revision that removed till-B carries removed: { lastSeq: 3, lastHash }. A relay that
    // (wrongly) kept taking till-B cannot get seqs 4-6 into another till's ledger.
    const server = new FakeSyncServer();
    const b = await client(server, 'till-B');
    const first = await chain('till-B', 1, 3);
    await b.t.push(first);
    await b.t.push(await chain('till-B', 1, 6));
    const lastHash = first[2]!.hash;
    const afterRemoval = async (
      former: LicenceDevice[],
      bounds: Array<{ lastSeq: number; lastHash: string }>,
    ) => {
      const t = createCloudTransport({
        baseUrl: 'https://sync.test',
        state: memoryStateStore(),
        fetch: server.fetch,
        autoRetry: false,
      });
      await t.init({
        syncKey: SYNC_KEY,
        licenceJson: LICENCE_JSON,
        licence: { licenceId: TEST_TENANT, devices: [listed('till-A', devA.publicKeyHex)] },
        deviceId: 'till-A',
        signer: (purpose, bind) =>
          Promise.resolve(
            createDeviceProof({
              deviceId: 'till-A',
              secretKeyHex: devA.secretKeyHex,
              licenceId: TEST_TENANT,
              purpose,
              nowMs: Date.now(),
              bind,
            }),
          ),
        formerDevices: former,
        removedBounds: bounds.map((x) => ({
          deviceId: 'till-B',
          pubKey: devB.publicKeyHex,
          removedAt: '2026-12-04T20:00:00Z',
          ...x,
        })),
      });
      return t;
    };
    const pullUntilRefused = async (t: CloudSyncTransport) => {
      const seen: number[] = [];
      try {
        for await (const page of t.pull(null)) seen.push(...page.ops.map((o) => o.seq));
        return { seen, refused: null, before: null };
      } catch (e) {
        expect(e).toBeInstanceOf(SyncBatchError);
        const err = e as SyncBatchError;
        // `before`: the cursor up to which everything verified (the batch of seqs 1-3).
        return { seen, refused: err.reason.code, before: err.before };
      }
    };
    const formerB = [listed('till-B', devB.publicKeyHex)];
    // Bounded at 3: the batch of seqs 1-3 verifies; the one holding 4-6 is refused as beyond the
    // removal, and the pull stops right after the first.
    expect(
      await pullUntilRefused(await afterRemoval(formerB, [{ lastSeq: 3, lastHash }])),
    ).toMatchObject({ refused: 'beyond_removal', before: c(1) });
    // A different op at the bound (another chain for that device) is refused too, and already in
    // the FIRST batch (the one holding seq 3), not only once seq 4 comes.
    expect(
      await pullUntilRefused(
        await afterRemoval(formerB, [{ lastSeq: 3, lastHash: 'f'.repeat(64) }]),
      ),
    ).toEqual({ seen: [], refused: 'beyond_removal', before: '0' });
    // A revision with no bound (removed offline, --no-relay-bound): any seq, as before.
    expect((await pullUntilRefused(await afterRemoval(formerB, []))).seen).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    // A till that joined AFTER the removal never installed a revision listing till-B: the
    // current revision's bound alone gives its key, so its ops verify up to the bound, and no
    // further (it used to stop at the first batch as an unknown device, so a device joining a
    // pharmacy with a removed device got none of its history).
    expect(
      await pullUntilRefused(await afterRemoval([], [{ lastSeq: 3, lastHash }])),
    ).toMatchObject({ refused: 'beyond_removal', before: c(1) });
    expect(
      await pullUntilRefused(await afterRemoval([], [{ lastSeq: 3, lastHash: 'f'.repeat(64) }])),
    ).toEqual({ seen: [], refused: 'beyond_removal', before: '0' });
    // A key no revision ever listed: refused as an unknown device.
    expect((await pullUntilRefused(await afterRemoval([], []))).refused).toBe('unknown_device');
  });

  describe.each(['cloud', 'LAN'] as const)(
    'history known only from a removal bound over %s',
    (route) => {
      const now = Date.UTC(2026, 11, 4, 19);
      async function history() {
        const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
        try {
          await runLedgerMigrations(db);
          const bus = await CommandBus.open(db, 'till-B', 'unenforced');
          return await Promise.all(
            [1, 2, 3].map((n) =>
              bus.dispatch(
                {
                  type: 'product.upserted',
                  payload: {
                    productId: `p-${String(n)}`,
                    fields: { brandName: `Test ${String(n)}` },
                  },
                },
                {
                  tenantId: 'ten-local',
                  branchId: 'br-1',
                  deviceId: 'till-B',
                  actorUserId: 'user-1',
                  nowMs: now,
                },
              ),
            ),
          );
        } finally {
          await db.destroy();
        }
      }

      async function setup(newerSchema = false) {
        const ops = await history();
        if (newerSchema) {
          const last = ops[2]!;
          last.schemaVersion = OP_SCHEMA_VERSION + 1;
          last.hash = await computeOpHash(last);
        }
        const server = new FakeSyncServer();
        server.pageBatches = 1;
        const writer = (await client(server, 'till-B')).t;
        await writer.push(ops.slice(0, 2));
        const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
        await runLedgerMigrations(db);
        const readOps = async () =>
          (await db.selectFrom('ops').select('seq').orderBy('seq').execute()).map((r) => r.seq);
        return {
          db,
          readOps,
          complete: () => writer.push(ops),
          async reader(lastHash = ops[2]!.hash) {
            const transport =
              route === 'LAN'
                ? await createLanTransport({
                    hubDeviceId: 'till-A',
                    licenceId: TEST_TENANT,
                    kid: (await deriveSyncKeys(SYNC_KEY, TEST_TENANT)).kid,
                    connection: {
                      fetch: server.fetch,
                      challenge: () => Promise.resolve('test-challenge'),
                    },
                  })
                : undefined;
            const { t } = await client(server, 'till-A', {
              licence: withoutB,
              removedBounds: [removedB(lastHash)],
              ...(transport ? { transport } : {}),
            });
            const bus = await CommandBus.open(db, 'till-A', 'unenforced');
            const relay = route === 'LAN' ? lanOpRelay(t) : asOpRelay(t);
            return new SyncEngine(db, bus, 'till-A', relay, { now: () => now });
          },
        };
      }

      it('applies all batches in order once the signed bound matches', async () => {
        const f = await setup();
        try {
          await f.complete();
          const engine = await f.reader();
          expect(await engine.syncOnce()).toMatchObject({ inserted: 3 });
          expect(await f.readOps()).toEqual([1, 2, 3]);
          expect((await engine.position()).pullCursor).toBe(c(2));
        } finally {
          await f.db.destroy();
        }
      });

      it('keeps the whole history when the ledger cannot admit its final op', async () => {
        const f = await setup(true);
        try {
          await f.complete();
          const engine = await f.reader();
          expect(await engine.syncOnce()).toMatchObject({
            blocked: { reason: 'update_app' },
            inserted: 0,
          });
          expect(await f.readOps()).toEqual([]);
          expect((await engine.position()).pullCursor).toBeNull();
        } finally {
          await f.db.destroy();
        }
      });

      it('refuses all held batches when the hash at the bound differs', async () => {
        const f = await setup();
        try {
          await f.complete();
          const engine = await f.reader('f'.repeat(64));
          await expect(engine.syncOnce()).rejects.toMatchObject({
            reason: { code: 'beyond_removal' },
            before: '0',
          });
          expect(await f.readOps()).toEqual([]);
          expect((await engine.position()).pullCursor).toBeNull();
        } finally {
          await f.db.destroy();
        }
      });

      it('keeps the cursor and applies nothing when the relay stops short of the signed bound', async () => {
        const f = await setup();
        try {
          const engine = await f.reader();
          await expect(engine.syncOnce()).rejects.toMatchObject({ reason: { code: 'bad_batch' } });
          expect(await f.readOps()).toEqual([]);
          expect((await engine.position()).pullCursor).toBeNull();
        } finally {
          await f.db.destroy();
        }
      });

      it('re-pulls held batches after a restart and applies the complete history once', async () => {
        const f = await setup();
        try {
          const first = await f.reader();
          await expect(first.syncOnce()).rejects.toBeInstanceOf(SyncBatchError);
          const restarted = await f.reader();
          await f.complete();
          expect(await restarted.syncOnce()).toMatchObject({ inserted: 3 });
          expect(await restarted.syncOnce()).toMatchObject({ inserted: 0 });
          expect(await f.readOps()).toEqual([1, 2, 3]);
          expect((await restarted.position()).pullCursor).toBe(c(2));
        } finally {
          await f.db.destroy();
        }
      });
    },
  );

  it('ignores signed beacons from a device no longer on the licence', async () => {
    const server = new FakeSyncServer();
    const { t: writer } = await client(server, 'till-B');
    await writer.publishBeacon({ 'till-A': { seq: 1, hash: 'f'.repeat(64) } });
    const fetch = server.fetch;
    server.fetch = (r) =>
      new URL(r.url).pathname.endsWith('/blobs')
        ? Promise.resolve(
            Response.json({
              blobs: [...server.blobs.keys()].map((key) => ({ key, device: 'till-B' })),
            }),
          )
        : fetch(r);
    const { t: reader } = await client(server, 'till-A', {
      licence: withoutB,
      removedBounds: [removedB('f'.repeat(64))],
    });
    const local = {
      headOf: () => ({ seq: 1, hash: 'a'.repeat(64) }),
      hashAt: () => 'a'.repeat(64),
    };
    const { t: stillListed } = await client(server, 'till-A');
    expect(await stillListed.compareBeacons(local)).toMatchObject([
      { kind: 'fork', reportedBy: 'till-B' },
    ]);
    expect(await reader.compareBeacons(local)).toEqual([]);
  });

  it('stores and fetches encrypted blobs, signed by their writer with a version', async () => {
    const server = new FakeSyncServer();
    const a = await client(server, 'till-A');
    const b = await client(server, 'till-B');
    const data = new TextEncoder().encode('made-up snapshot for a new till');
    await a.t.putBlob('snapshot/till-A', data, 42);
    expect(new TextDecoder().decode(server.blobs.get('snapshot/till-A'))).not.toContain('made-up');
    expect(await b.t.getBlob('snapshot/till-A')).toEqual(data);
    expect(await b.t.getBlobVerified('snapshot/till-A')).toMatchObject({
      deviceId: 'till-A',
      version: 42,
    });
    await expect(b.t.getBlob('snapshot/none')).rejects.toMatchObject({ status: 404 });
    await expect(b.t.putBlob('../x', data)).rejects.toThrow('Not a valid file name');
  });

  it('only pushes its own chained ops', async () => {
    const server = new FakeSyncServer();
    const a = await client(server, 'till-A');
    expect(() => a.t.push(Array.from([{ id: 'x', hlc: '1', type: 't', payload: {} }]))).toThrow(
      'chained',
    );
    expect(() => void a.t.push([])).not.toThrow();
    await expect(
      Promise.resolve().then(async () => a.t.push(await chain('till-B', 1, 1))),
    ).rejects.toThrow('own ops');
  });
});

describe('engine relay adapter', () => {
  it('pushes once with no queue; gaps and forks are an explicit conflict; throws offline', async () => {
    const server = new FakeSyncServer();
    const a = await client(server, 'till-A');
    const relay = asOpRelay(a.t);
    expect(relay.relayId).toBe(a.t.relayId);
    const ops = await chain('till-A', 1, 6);
    expect(await relay.push('till-A', ops.slice(0, 3))).toEqual({ acceptedSeq: 3 });
    // A gap: the server says where it is.
    expect(await relay.push('till-A', ops.slice(4))).toEqual({ acceptedSeq: 3, conflict: 'gap' });
    // A different chain continuing seq 3 (a restored till that wrote other ops): a fork.
    const other = await chain('till-A', 4, 1, 'e'.repeat(64));
    expect(await relay.push('till-A', other)).toEqual({ acceptedSeq: 3, conflict: 'fork' });
    expect(server.batches).toHaveLength(1);
    // The same range with other content is a fork too, not a duplicate.
    const forked = await chain('till-A', 1, 3, 'd'.repeat(64));
    expect(await relay.push('till-A', forked)).toEqual({ acceptedSeq: 3, conflict: 'fork' });
    expect(await relay.push('till-A', ops.slice(0, 3))).toEqual({ acceptedSeq: 3 });
    expect(await relay.push('till-A', ops.slice(3))).toEqual({ acceptedSeq: 6 });
    server.offline = true;
    await expect(
      relay.push('till-A', await chain('till-A', 7, 1, ops[5]!.hash)),
    ).rejects.toMatchObject({
      code: 'network',
    });
    expect(a.sleeps).toEqual([]); // no retry loop: the engine retries next round
    await expect(relay.push('till-B', ops)).rejects.toThrow('own device');
  });

  it('a lost reply then a longer re-send delivers everything (review repro 1)', async () => {
    const server = new FakeSyncServer();
    const a = await client(server, 'till-A');
    const relay = asOpRelay(a.t);
    const ops = await chain('till-A', 1, 6);
    server.loseNextReply = true;
    await expect(relay.push('till-A', ops.slice(0, 3))).rejects.toMatchObject({ code: 'network' });
    expect(server.heads.get('till-A')).toBe(3); // stored, but the till never heard
    expect(await relay.push('till-A', ops)).toEqual({ acceptedSeq: 6 });
    expect(server.heads.get('till-A')).toBe(6);
    expect(server.batches.map((x) => [x.f, x.to])).toEqual([
      [1, 3],
      [4, 6],
    ]);
  });

  it('a different chain below the mark is a fork, not success (review repro 2)', async () => {
    const server = new FakeSyncServer();
    const first = asOpRelay((await client(server, 'till-A')).t);
    expect(await first.push('till-A', await chain('till-A', 1, 3))).toEqual({ acceptedSeq: 3 });
    // A till restored from an old backup re-wrote seq 1-2 differently and pushes them.
    const restored = asOpRelay((await client(server, 'till-A')).t);
    const other = await chain('till-A', 1, 2, 'c'.repeat(64));
    expect(await restored.push('till-A', other)).toEqual({ acceptedSeq: 3, conflict: 'fork' });
    // Its own, matching copy below the mark is fine (nothing to send, no conflict).
    const same = (await chain('till-A', 1, 3)).slice(0, 2);
    expect(await restored.push('till-A', same)).toEqual({ acceptedSeq: 3 });
  });

  it('restarts from the beginning when the relay does not know the cursor', async () => {
    const server = new FakeSyncServer();
    const a = await client(server, 'till-A');
    await a.t.push(await chain('till-A', 1, 2));
    const relay = asOpRelay((await client(server, 'till-B')).t);
    const p = await relay.pull(null, 100);
    expect(p).toMatchObject({ cursor: c(1), more: false });
    expect(p.reset).toBeUndefined();
    // The relay object was re-created (its storage wiped) and filled again.
    server.wipe('f1f1f1f1f1f1f1f1');
    await (await client(server, 'till-A')).t.push(await chain('till-A', 1, 1)); // a fresh till
    const again = await relay.pull(p.cursor, 100);
    expect(again).toMatchObject({ reset: true, cursor: 'f1f1f1f1f1f1f1f1:1' });
    expect(again.ops.map((o) => o.seq)).toEqual([1]);
  });

  it('pulls one page per call with a limit, and own ops only when asked', async () => {
    const server = new FakeSyncServer();
    const a = await client(server, 'till-A');
    const b = await client(server, 'till-B');
    const opsA = await chain('till-A', 1, 6);
    for (let i = 0; i < 6; i += 2) await a.t.push(opsA.slice(0, i + 2));
    await b.t.push(await chain('till-B', 1, 1));
    const relay = asOpRelay(b.t);
    const p1 = await relay.pull(null, 3);
    expect(p1.ops.map((o) => o.seq)).toEqual([1, 2, 3, 4]); // whole batches
    expect(p1.more).toBe(true);
    const p2 = await relay.pull(p1.cursor, 3);
    expect(p2.ops.map((o) => o.seq)).toEqual([5, 6]);
    // Its own batch (cursor 4) is passed over in the same page.
    expect(p2).toMatchObject({ more: false, cursor: c(4) });
    // A till restored from an older backup asks for its own later ops back.
    const own = await relay.pull(null, 100, { includeOwnAfterSeq: 0 });
    expect(own.ops.filter((o) => o.deviceId === 'till-B').map((o) => o.seq)).toEqual([1]);
    const none = await relay.pull(null, 100, { includeOwnAfterSeq: 1 });
    expect(none.ops.some((o) => o.deviceId === 'till-B')).toBe(false);
  });
});

describe('subscribe', () => {
  function fakeSockets() {
    const made: (WebSocketLike & { url: string })[] = [];
    const factory = (url: string) => {
      const ws: WebSocketLike & { url: string } = {
        url,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: () => undefined,
      };
      made.push(ws);
      return ws;
    };
    return { made, factory };
  }
  /** Waits (polling) until `cond` holds: WebCrypto finishes off the main thread. */
  const until = async (cond: () => boolean, ms = 5000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 2));
    }
  };

  it('signs a WebSocket in with a ticket and reports new cursors once', async () => {
    const server = new FakeSyncServer();
    const { made, factory } = fakeSockets();
    const a = await client(server, 'till-A', { webSocket: factory });
    const got: string[] = [];
    const stop = a.t.subscribe((c) => got.push(c));
    await until(() => made.length > 0);
    const ws = made[0];
    if (!ws) throw new Error('no socket');
    expect(ws.url).toMatch(/^wss:\/\/sync\.test\/v1\/sync\/ws\?ticket=/);
    expect(ws.url).not.toContain(TEST_TENANT);
    ws.onopen?.({});
    ws.onmessage?.({ data: JSON.stringify({ op: 'ready', cursor: c(0) }) });
    ws.onmessage?.({ data: JSON.stringify({ op: 'new', cursor: c(3) }) });
    ws.onmessage?.({ data: JSON.stringify({ op: 'new', cursor: c(3) }) });
    ws.onmessage?.({ data: 'garbage' });
    ws.onmessage?.({ data: JSON.stringify({ op: 'new', cursor: c(4) }) });
    expect(got).toEqual([c(3), c(4)]);
    stop();
  });

  it('polls after the caller cursor once a minute when nothing is new', async () => {
    const server = new FakeSyncServer(); // its `wait` never holds: the worst case
    const b = await client(server, 'till-B');
    await b.t.push(await chain('till-B', 1, 2));
    await b.t.push(await chain('till-B', 1, 4));
    const a = await client(server, 'till-A', { sleepsAllowed: 4 });
    const relay = asOpRelay(a.t);
    const page = await relay.pull(null, 100);
    expect(page.cursor).toBe(c(2));
    const got: string[] = [];
    const stop = relay.subscribe((c) => got.push(c));
    await until(() => a.sleeps.length >= 5);
    // Already pulled to the head: nothing to announce, and no tight loop.
    expect(got).toEqual([]);
    expect(a.sleeps).toEqual([60_000, 60_000, 60_000, 60_000, 60_000]);
    const waits = server.requests.filter((r) => r.path.startsWith('/v1/sync/wait'));
    expect(waits).toHaveLength(5);
    expect(waits.every((r) => r.path === `/v1/sync/wait?after=${c(2)}`)).toBe(true);
    stop();
  });

  it('falls back to polling after the socket keeps failing', async () => {
    const server = new FakeSyncServer();
    const { made, factory } = fakeSockets();
    const a = await client(server, 'till-A', { webSocket: factory });
    const b = await client(server, 'till-B');
    await b.t.push(await chain('till-B', 1, 1));
    const got: string[] = [];
    const stop = a.t.subscribe((c) => {
      got.push(c);
      stop();
    });
    for (let i = 0; i < 3; i++) {
      await until(() => made.length > i);
      made[i]?.onclose?.({});
    }
    await until(() => got.length > 0);
    expect(made).toHaveLength(3);
    expect(got).toEqual([c(1)]);
    expect(server.requests.some((r) => r.path.startsWith('/v1/sync/wait?after=0'))).toBe(true);
  });
});
