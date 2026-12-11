/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import {
  CommandBus,
  computeOpHash,
  OP_SCHEMA_VERSION,
  PatientErasedPayloadSchema,
  patientScrubDigest,
  scrubbedUpsertPayload,
} from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import {
  createDeviceProof,
  generateDeviceKeyPair,
  signRemovalNotice,
  signPharmacyHistoryReset,
  type LicenceDevice,
} from '@dawa/licensing';
import { describe, expect, it, vi } from 'vitest';
import { SyncEngine } from '../engine.js';
import type { ChainedSyncOp } from '../index.js';
import { createLanTransport, lanOpRelay } from '../lan/transport.js';
import { deriveSyncKeys, newSyncKey } from './crypto.js';
import {
  SYNC_LICENCE_HEADER,
  SYNC_LIMITS,
  fromB64u,
  parseCursor,
  type PullResponse,
} from './protocol.js';
import { FakeSyncServer, TEST_TENANT, chain } from './testkit.js';
import {
  POLL_IDLE_MS,
  SyncBatchError,
  SyncHttpError,
  asOpRelay,
  CATCH_UP_PAGE_OPS,
  createCloudTransport,
  memoryStateStore,
  type CloudInit,
  type CloudSyncTransport,
  type WebSocketLike,
} from './transport.js';

const devA = generateDeviceKeyPair();
const devB = generateDeviceKeyPair();
const devC = generateDeviceKeyPair();
const devD = generateDeviceKeyPair();
const testKeys = { 'till-A': devA, 'till-B': devB, 'till-C': devC, 'till-D': devD };
const listed = (deviceId: string, pubKey: string): LicenceDevice => ({
  deviceId,
  pubKey,
  fingerprintHash: 'a'.repeat(64),
  activatedAt: '2026-12-01T08:00:00Z',
});
const LICENCE = {
  licenceId: TEST_TENANT,
  devices: [
    listed('till-A', devA.publicKeyHex),
    listed('till-B', devB.publicKeyHex),
    listed('till-C', devC.publicKeyHex),
    listed('till-D', devD.publicKeyHex),
  ],
};
const LICENCE_JSON = JSON.stringify({ licenceId: TEST_TENANT, note: 'made-up licence file' });
const SYNC_KEY = newSyncKey();
const E = 'e0e0e0e0e0e0e0e0';
/** A cursor of the fake relay's epoch. */
const c = (n: number) => `${E}:${String(n)}`;

async function client(
  server: FakeSyncServer,
  deviceId: keyof typeof testKeys,
  over: {
    state?: ReturnType<typeof memoryStateStore>;
    webSocket?: (url: string) => WebSocketLike;
    readOwnOps?: (after: number, limit: number) => Promise<ChainedSyncOp[]>;
    syncKey?: Uint8Array;
    licence?: CloudInit['licence'];
    formerDevices?: CloudInit['formerDevices'];
    removedBounds?: CloudInit['removedBounds'];
    historyReset?: CloudInit['historyReset'];
    transport?: CloudSyncTransport;
    hasHistoryBound?: CloudInit['hasHistoryBound'];
    readHistoryErases?: CloudInit['readHistoryErases'];
    isScrubbed?: CloudInit['isScrubbed'];
    /** Sleeps resolve at once for the first N calls, then never (stops background loops). */
    sleepsAllowed?: number;
    /** Called with each sleep before it resolves (a test clock moves on). */
    onSleep?: (ms: number) => void;
    now?: () => number;
    quietMs?: () => number;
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
        over.onSleep?.(ms);
        return sleeps.length <= (over.sleepsAllowed ?? Infinity)
          ? Promise.resolve()
          : new Promise<void>(() => undefined);
      },
      random: () => 0.5,
      autoRetry: false,
      ...(over.webSocket ? { webSocket: over.webSocket } : {}),
      ...(over.now ? { now: over.now } : {}),
      ...(over.quietMs ? { quietMs: over.quietMs } : {}),
    });
  const keys = testKeys[deviceId];
  await t.init({
    syncKey: over.syncKey ?? SYNC_KEY,
    licenceJson: LICENCE_JSON,
    licence: over.licence ?? LICENCE,
    ...(over.formerDevices ? { formerDevices: over.formerDevices } : {}),
    ...(over.removedBounds ? { removedBounds: over.removedBounds } : {}),
    historyReset: over.historyReset,
    ...(over.hasHistoryBound ? { hasHistoryBound: over.hasHistoryBound } : {}),
    ...(over.readHistoryErases ? { readHistoryErases: over.readHistoryErases } : {}),
    ...(over.isScrubbed ? { isScrubbed: over.isScrubbed } : {}),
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

function watchPullOps(server: FakeSyncServer): () => number {
  const fetch = server.fetch;
  let delivered = 0;
  server.fetch = async (request) => {
    const response = await fetch(request);
    if (response.ok && new URL(request.url).pathname.endsWith('/pull')) {
      const { batches } = (await response.clone().json()) as PullResponse;
      for (const batch of batches) {
        const cursor = parseCursor(batch.cursor);
        const stored = server.batches.find((b) => b.cursor === cursor?.n);
        if (!stored) throw new Error('The fake relay did not store this batch');
        delivered += stored.to - stored.f + 1;
      }
    }
    return response;
  };
  return () => delivered;
}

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

      function useRetryClock() {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(now);
        return (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
      }

      async function readerRelay(
        server: FakeSyncServer,
        options: NonNullable<Parameters<typeof client>[2]>,
      ) {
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
                ...(options.state ? { historyState: options.state } : {}),
              })
            : undefined;
        const { t } = await client(server, 'till-A', {
          licence: withoutB,
          ...options,
          ...(transport ? { transport } : {}),
        });
        return route === 'LAN' ? lanOpRelay(t) : asOpRelay(t);
      }

      async function history(deviceId = 'till-B', count = 3) {
        const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
        try {
          await runLedgerMigrations(db);
          const bus = await CommandBus.open(db, deviceId, 'unenforced');
          return await Promise.all(
            Array.from({ length: count }, (_, i) => i + 1).map((n) =>
              bus.dispatch(
                {
                  type: 'product.upserted',
                  payload: {
                    productId: `p-${deviceId}-${String(n)}`,
                    fields: { brandName: `Test ${String(n)}` },
                  },
                },
                {
                  tenantId: 'ten-local',
                  branchId: 'br-1',
                  deviceId,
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
        const state = memoryStateStore();
        return {
          db,
          readOps,
          server,
          complete: () => writer.push(ops),
          async reader(lastHash = ops[2]!.hash) {
            const relay = await readerRelay(server, { removedBounds: [removedB(lastHash)], state });
            const bus = await CommandBus.open(db, 'till-A', 'unenforced');
            return new SyncEngine(db, bus, 'till-A', relay, { now: () => now });
          },
        };
      }

      it.runIf(route === 'cloud')(
        'asks for normal pages, not catch-up ones, until the removed history is held (review #160)',
        async () => {
          const server = new FakeSyncServer();
          const retired = await history();
          await (await client(server, 'till-B')).t.pushOnce(retired);
          const bound = removedB(retired[2]!.hash);
          let held = false;
          const relay = await readerRelay(server, {
            removedBounds: [bound],
            hasHistoryBound: (device, seq, hash) =>
              Promise.resolve(
                held &&
                  device === bound.deviceId &&
                  seq === bound.lastSeq &&
                  hash === bound.lastHash,
              ),
          });
          // Not held yet: a page can be atomic, so no big pages.
          expect(relay.catchUpPageSize).toBeUndefined();
          const page = await relay.pull(null, 30);
          expect(page.atomic).toBe(true);
          await Promise.resolve();
          expect(relay.catchUpPageSize).toBeUndefined();
          // Once the ledger holds it (checked in the background), catch-up pages again.
          held = true;
          expect(relay.catchUpPageSize).toBeUndefined();
          await vi.waitFor(() => expect(relay.catchUpPageSize).toBe(CATCH_UP_PAGE_OPS));
        },
      );

      it.each(['zero bound', 'few ops', 'old bound without relay data'] as const)(
        'finishes the joining till’s catch-up after a retirement with %s',
        async (variant) => {
          const server = new FakeSyncServer();
          server.pageBatches = 1;
          const owner = await history('till-D', 128);
          const retired = await history();
          const readPulled = watchPullOps(server);
          const pc = (await client(server, 'till-D')).t;
          await pc.pushOnce(owner.slice(0, 64));
          if (variant === 'few ops') {
            const phone = (await client(server, 'till-B')).t;
            await phone.pushOnce(retired.slice(0, 1));
            await phone.pushOnce(retired.slice(1));
          }
          await pc.pushOnce(owner.slice(64));
          const bound =
            variant === 'zero bound' ? { ...removedB(''), lastSeq: 0 } : removedB(retired[2]!.hash);
          const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
          try {
            await runLedgerMigrations(db);
            const bus = await CommandBus.open(db, 'till-A', 'unenforced');
            const relay = await readerRelay(server, {
              licence: {
                ...withoutB,
                devices: [...withoutB.devices, listed('till-D', devD.publicKeyHex)],
              },
              removedBounds: [bound],
              hasHistoryBound: async (device, seq, hash) =>
                Boolean(
                  await db
                    .selectFrom('ops')
                    .select('id')
                    .where('device_id', '=', device)
                    .where('seq', '=', seq)
                    .where('hash', '=', hash)
                    .executeTakeFirst(),
                ),
            });
            const engine = new SyncEngine(db, bus, 'till-A', relay, { now: () => now });
            const rounds = [];
            const downloaded = [];
            for (let i = 0; i < 3; i++) {
              const report = await engine.syncOnce();
              downloaded.push(readPulled());
              rounds.push({
                pulled: report.pulled,
                blocked: report.blocked?.reason ?? null,
                cursor: (await engine.position()).pullCursor,
              });
            }
            const count = variant === 'few ops' ? 131 : 128;
            const cursor = c(server.batches.length);
            expect(rounds).toEqual([
              { pulled: count, blocked: null, cursor },
              { pulled: 0, blocked: null, cursor },
              { pulled: 0, blocked: null, cursor },
            ]);
            expect(downloaded[0]).toBeGreaterThanOrEqual(count);
            expect(downloaded).toEqual([downloaded[0], downloaded[0], downloaded[0]]);
            expect(await db.selectFrom('ops').select('id').execute()).toHaveLength(count);
          } finally {
            await db.destroy();
          }
        },
      );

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

      it('commits a verified page as a unit when a later change on it cannot be admitted', async () => {
        const server = new FakeSyncServer();
        server.pageBatches = 2;
        const ops = await history();
        await (await client(server, 'till-B')).t.pushOnce(ops);
        const [sample] = await history('till-D', 1);
        const future = { ...sample!, schemaVersion: OP_SCHEMA_VERSION + 1 };
        await (
          await client(server, 'till-D')
        ).t.pushOnce([{ ...future, hash: await computeOpHash(future) } as ChainedSyncOp]);
        const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
        try {
          await runLedgerMigrations(db);
          const relay = await readerRelay(server, {
            licence: {
              ...withoutB,
              devices: [...withoutB.devices, listed('till-D', devD.publicKeyHex)],
            },
            removedBounds: [removedB(ops[2]!.hash)],
          });
          const engine = new SyncEngine(
            db,
            await CommandBus.open(db, 'till-A', 'unenforced'),
            'till-A',
            relay,
            { now: () => now },
          );
          expect(await engine.syncOnce()).toMatchObject({
            inserted: 0,
            blocked: { reason: 'update_app' },
          });
          expect((await engine.position()).pullCursor).toBeNull();
        } finally {
          await db.destroy();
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
          expect(await engine.syncOnce()).toMatchObject({
            blocked: { reason: 'removed_history_incomplete' },
          });
          expect(await f.readOps()).toEqual([]);
          expect((await engine.position()).pullCursor).toBeNull();
        } finally {
          await f.db.destroy();
        }
      });

      it('keeps the first delivery and the indexed proof across restart and retry rounds', async () => {
        const f = await setup();
        const advance = useRetryClock();
        try {
          const pulledOps = watchPullOps(f.server);
          const first = await f.reader();
          expect(await first.syncOnce()).toMatchObject({
            blocked: { reason: 'removed_history_incomplete' },
          });
          const requested = f.server.requests.length;
          expect(pulledOps()).toBe(2);

          const restarted = await f.reader();
          for (let round = 0; round < 3; round++) {
            advance(1 / 4);
            expect(await restarted.syncOnce()).toMatchObject({ inserted: 0 });
          }
          expect(pulledOps()).toBe(2);
          expect(
            f.server.requests.slice(requested).filter((r) => r.path.includes('/held?')),
          ).toEqual([]);

          await f.complete();
          advance(1 / 4);
          expect(await restarted.syncOnce()).toMatchObject({ inserted: 3 });
          expect(await restarted.syncOnce()).toMatchObject({ inserted: 0 });
          expect(await f.readOps()).toEqual([1, 2, 3]);
          expect((await restarted.position()).pullCursor).toBe(c(2));
          // The withheld delivery page is read once when it is released.
          expect(pulledOps()).toBe(5);
          const lookups = f.server.requests
            .slice(requested)
            .filter((r) => r.path.includes('/held?'));
          expect(
            lookups.map((r) => new URL(r.path, 'https://sync.test').searchParams.get('seq')),
          ).toEqual(['3']);
        } finally {
          vi.useRealTimers();
          await f.db.destroy();
        }
      });

      it('backs off incomplete indexed history up to one hour', async () => {
        const f = await setup();
        const advance = useRetryClock();
        try {
          const engine = await f.reader();
          const heldRequests = () =>
            f.server.requests.filter((r) => r.path.includes('/held?')).length;
          expect(await engine.syncOnce()).toMatchObject({
            blocked: { reason: 'removed_history_incomplete' },
          });
          expect(heldRequests()).toBe(2);
          for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
            const before = heldRequests();
            advance(minutes - 0.25);
            await engine.syncOnce();
            expect(heldRequests()).toBe(before);
            advance(0.25);
            expect(await engine.syncOnce()).toMatchObject({
              blocked: { reason: 'removed_history_incomplete' },
            });
            expect(heldRequests()).toBe(before + 1);
          }
          expect(await f.readOps()).toEqual([]);
        } finally {
          vi.useRealTimers();
          await f.db.destroy();
        }
      });

      it.each(['terminal', 'self-vouched', 'vouched by a listed device'] as const)(
        'refuses a %s erased placeholder in the removed history',
        async (variant) => {
          const server = new FakeSyncServer();
          const a: ChainedSyncOp[] = await history();
          const original = a[variant === 'terminal' ? 2 : 1]!;
          const createdAt = new Date(now).toISOString();
          const placeholder = {
            ...original,
            type: 'patient.upserted',
            payload: scrubbedUpsertPayload('pat-test', createdAt),
          };
          a[original.seq - 1] = placeholder;
          const erase = {
            type: 'patient.erased',
            payload: {
              patientId: 'pat-test',
              erasedAt: createdAt,
              basis: 'patient_request',
              scrubbedOps: { [original.id]: await patientScrubDigest('pat-test', createdAt) },
            },
          };
          if (variant === 'self-vouched') {
            const op = { ...a[2]!, ...erase };
            a[2] = { ...op, hash: await computeOpHash(op) };
          }
          if (variant === 'vouched by a listed device') {
            const op = { ...(await history('till-C', 1))[0]!, ...erase };
            const writer = (await client(server, 'till-C')).t;
            const hashed = { ...op, hash: await computeOpHash(op) };
            await writer.pushOnce([hashed]);
          }
          const writer = (
            await client(server, 'till-B', {
              isScrubbed: (op) => op.id === placeholder.id,
            })
          ).t;
          await writer.pushOnce(a);
          const relay = await readerRelay(server, {
            licence: {
              ...withoutB,
              devices: [...withoutB.devices, listed('till-C', devC.publicKeyHex)],
            },
            removedBounds: [removedB(a[2]!.hash)],
          });
          expect(await relay.pull(null, 30)).toMatchObject({
            ops: [],
            checkpoint: '0',
            historyIssue: { reason: 'removed_history_unverifiable' },
          });
        },
      );

      async function pinnedEraseFixture(
        timing: 'before' | 'after',
        mismatch?: 'hash' | 'previous link' | 'digest',
      ) {
        const [first, sample, last] = await history();
        const patientId = 'pat-test';
        const createdAt = new Date(now).toISOString();
        const upsert = {
          ...sample!,
          type: 'patient.upserted',
          payload: { patientId, createdAt, fields: { name: 'Test patient' } },
        };
        const original = { ...upsert, hash: await computeOpHash(upsert) };
        const placeholder = { ...original, payload: scrubbedUpsertPayload(patientId, createdAt) };
        const final = { ...last!, prevHash: original.hash };
        const removed = [first!, placeholder, { ...final, hash: await computeOpHash(final) }];
        const removedAt = Date.parse(removedB(removed[2]!.hash).removedAt);
        const erasedAt = removedAt + (timing === 'before' ? -1_000 : 1_000);
        const erase = {
          ...(await history('till-C', 1))[0]!,
          type: 'patient.erased' as const,
          hlc: `${String(erasedAt)}-0000-till-C`,
          payload: {
            patientId,
            erasedAt: new Date(erasedAt).toISOString(),
            basis: 'patient_request' as const,
            scrubbedOps: {
              [original.id]:
                mismatch === 'digest'
                  ? 'a'.repeat(64)
                  : await patientScrubDigest(patientId, createdAt),
            },
            scrubbedOpLinks: {
              [original.id]: {
                hash: mismatch === 'hash' ? 'a'.repeat(64) : original.hash,
                prevHash: mismatch === 'previous link' ? 'a'.repeat(64) : original.prevHash,
              },
            },
          },
        };
        return {
          removed,
          placeholder,
          erase: { ...erase, hash: await computeOpHash(erase) },
          bound: removedB(removed[2]!.hash),
        };
      }

      it('refuses a self-erase from a prefix the relay replaced', async () => {
        const advance = useRetryClock();
        const server = new FakeSyncServer();
        const fixture = await pinnedEraseFixture('before');
        const replacement = fixture.removed[2]!;
        const erase = { ...replacement, type: fixture.erase.type, payload: fixture.erase.payload };
        const discarded = { ...erase, hash: await computeOpHash(erase) };
        const last = (await chain('till-B', 4, 1, replacement.hash))[0]!;
        const writer = (
          await client(server, 'till-B', { isScrubbed: (op) => op.id === fixture.placeholder.id })
        ).t;
        const options = {
          removedBounds: [{ ...fixture.bound, lastSeq: last.seq, lastHash: last.hash }],
          state: memoryStateStore(),
        };
        await writer.pushOnce([...fixture.removed.slice(0, 2), discarded]);
        const relay = await readerRelay(server, options);
        expect(await relay.pull(null, 30)).toMatchObject({
          ops: [],
          checkpoint: '0',
          historyIssue: { reason: 'removed_history_incomplete' },
        });

        server.wipe('f'.repeat(16));
        await writer.pushOnce([...fixture.removed, last]);
        advance(1);
        const restarted = await readerRelay(server, options);
        expect(await restarted.pull(null, 30)).toMatchObject({
          ops: [],
          checkpoint: '0',
          historyIssue: { reason: 'removed_history_unverifiable' },
        });
      });

      it.each(['inside bound', 'past bound', 'legacy', 'wrong pin'] as const)(
        'keeps syncing sales with a retired till’s own erase (%s)',
        async (variant) => {
          const advance = useRetryClock();
          const server = new FakeSyncServer();
          server.pageBatches = 1;
          const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
          const source = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
          try {
            await runLedgerMigrations(db);
            await runLedgerMigrations(source);
            const a = await CommandBus.open(db, 'till-A', 'unenforced');
            const b = await CommandBus.open(source, 'till-B', 'unenforced');
            const ctx = {
              tenantId: 'ten-local',
              branchId: 'br-1',
              deviceId: 'till-B',
              actorUserId: 'user-1',
              nowMs: now,
            };
            const at = new Date(now).toISOString();
            const patientId = 'patient-self-erase';
            const upsert = await b.dispatch(
              {
                type: 'patient.upserted',
                payload: { patientId, createdAt: at, fields: { name: 'Test patient' } },
              },
              ctx,
            );
            const product = await b.dispatch(
              {
                type: 'product.upserted',
                payload: { productId: 'p-b', fields: { brandName: 'B' } },
              },
              ctx,
            );
            let erase = await b.dispatch(
              {
                type: 'patient.erased',
                payload: { patientId, erasedAt: at, basis: 'patient_request', scrubbedOps: {} },
              },
              ctx,
            );
            const { scrubbedOpLinks, ...legacy } = PatientErasedPayloadSchema.parse(erase.payload);
            expect(scrubbedOpLinks?.[upsert.id]).toEqual({
              hash: upsert.hash,
              prevHash: upsert.prevHash,
            });
            if (variant === 'legacy' || variant === 'wrong pin') {
              const payload =
                variant === 'legacy'
                  ? legacy
                  : {
                      ...legacy,
                      scrubbedOpLinks: {
                        [upsert.id]: { hash: upsert.hash, prevHash: 'a'.repeat(64) },
                      },
                    };
              erase = { ...erase, payload };
              erase = { ...erase, hash: await computeOpHash(erase) };
            }
            const placeholder = { ...upsert, payload: scrubbedUpsertPayload(patientId, at) };
            const d = await history('till-D', 2);
            const writerD = (await client(server, 'till-D')).t;
            const writerB = (
              await client(server, 'till-B', { isScrubbed: (op) => op.id === upsert.id })
            ).t;
            await writerD.pushOnce(d.slice(0, 1));
            await writerB.pushOnce([placeholder]);
            await writerB.pushOnce([product]);
            await writerB.pushOnce([erase]);
            await writerD.pushOnce(d.slice(1));
            const last = variant === 'past bound' ? product : erase;
            const options = {
              licence: {
                ...withoutB,
                devices: [...withoutB.devices, listed('till-D', devD.publicKeyHex)],
              },
              removedBounds: [{ ...removedB(last.hash), lastSeq: last.seq }],
              state: memoryStateStore(),
            };
            const local = { ...ctx, deviceId: 'till-A' };
            await a.dispatch(
              {
                type: 'product.upserted',
                payload: { productId: 'p-a', fields: { brandName: 'A' } },
              },
              local,
            );
            // The unit the sales below use (the bus checks it since R1-S1).
            await a.dispatch(
              {
                type: 'product_unit.upserted',
                payload: {
                  productId: 'p-a',
                  level: 'tab',
                  name: 'Tablet',
                  baseQty: 1,
                  sellPriceUgx: 500,
                  splittable: false,
                },
              },
              local,
            );
            await a.dispatch(
              {
                type: 'shift.opened',
                payload: { shiftId: 'shift-a', userId: 'user-1', openingFloatUgx: 0, openedAt: at },
              },
              local,
            );
            const sell = (n: number) =>
              a.dispatch(
                {
                  type: 'sale.completed',
                  payload: {
                    saleId: `sale-${String(n)}`,
                    number: `sale-${String(n)}`,
                    shiftId: 'shift-a',
                    channel: 'retail',
                    cashierId: 'user-1',
                    subtotalUgx: 500,
                    discountUgx: 0,
                    taxUgx: 0,
                    totalUgx: 500,
                    roundingUgx: 0,
                    createdAt: at,
                    lines: [
                      {
                        lineId: `line-${String(n)}`,
                        productId: 'p-a',
                        batchId: null,
                        movementId: `movement-${String(n)}`,
                        unitLevel: 'tab',
                        qty: 1,
                        qtyBase: 1,
                        unitPriceUgx: 500,
                        discountUgx: 0,
                        costBaseUgx: 0,
                      },
                    ],
                    payments: [{ paymentId: `pay-${String(n)}`, method: 'cash', amountUgx: 500 }],
                  },
                },
                local,
              );
            const firstSale = await sell(1);
            const makeEngine = async () =>
              new SyncEngine(db, a, 'till-A', await readerRelay(server, options), {
                now: Date.now,
              });
            const engine = await makeEngine();
            const accepted = variant === 'inside bound';
            expect(await engine.syncOnce()).toMatchObject({
              inserted: accepted ? 5 : 1,
              pushed: firstSale.seq,
              blocked: accepted ? null : { reason: 'removed_history_unverifiable' },
            });
            expect(server.heads.get('till-A')).toBe(firstSale.seq);
            expect(server.hashes.get('till-A')).toBe(firstSale.hash);
            const ids = (await db.selectFrom('ops').select('id').execute()).map((row) => row.id);
            expect(ids).toContain(d[0]!.id);
            for (const op of [placeholder, product, erase, d[1]!]) {
              expect(ids.includes(op.id)).toBe(accepted);
            }
            if (accepted) {
              expect(await a.pendingScrubs()).toEqual([]);
              return;
            }
            expect((await engine.position()).pullCursor).toBe(c(1));
            const indexes = () => server.requests.filter((r) => r.path.includes('/held?')).length;
            const downloads = indexes();
            const secondSale = await sell(2);
            const restarted = await makeEngine();
            for (const minutes of [0, 1, 1]) {
              advance(minutes);
              expect(await restarted.syncOnce()).toMatchObject({
                inserted: 0,
                blocked: { reason: 'removed_history_unverifiable' },
              });
              expect((await restarted.position()).pullCursor).toBe(c(1));
              expect(indexes()).toBe(downloads);
            }
            expect(server.hashes.get('till-A')).toBe(secondSale.hash);
          } finally {
            await source.destroy();
            await db.destroy();
          }
        },
      );

      it('uses a matching erase before removal from a listed device in the local ledger', async () => {
        const server = new FakeSyncServer();
        const f = await pinnedEraseFixture('before');
        const writer = (
          await client(server, 'till-B', { isScrubbed: (op) => op.id === f.placeholder.id })
        ).t;
        await writer.pushOnce(f.removed);
        const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
        try {
          await runLedgerMigrations(db);
          const bus = await CommandBus.open(db, 'till-A', 'unenforced');
          await bus.ingestRemoteOps([f.erase], now);
          const relay = await readerRelay(server, {
            licence: {
              ...withoutB,
              devices: [...withoutB.devices, listed('till-C', devC.publicKeyHex)],
            },
            removedBounds: [f.bound],
            readHistoryErases: async () =>
              (
                await db
                  .selectFrom('ops')
                  .select(['device_id', 'payload'])
                  .where('type', '=', 'patient.erased')
                  .execute()
              ).map((row) => ({
                deviceId: row.device_id,
                payload: JSON.parse(row.payload) as unknown,
              })),
          });
          const engine = new SyncEngine(db, bus, 'till-A', relay, { now: () => now });
          expect(await engine.syncOnce()).toMatchObject({ inserted: 3, blocked: null });
          expect(await bus.pendingScrubs()).toEqual([]);
        } finally {
          await db.destroy();
        }
      });

      it('refuses a matching local erase from a device no longer listed', async () => {
        const server = new FakeSyncServer();
        const f = await pinnedEraseFixture('before');
        await (
          await client(server, 'till-B', { isScrubbed: (op) => op.id === f.placeholder.id })
        ).t.pushOnce(f.removed);
        const relay = await readerRelay(server, {
          licence: withoutB,
          removedBounds: [f.bound],
          readHistoryErases: () => Promise.resolve([f.erase]),
        });
        expect(await relay.pull(null, 30)).toMatchObject({
          ops: [],
          checkpoint: '0',
          historyIssue: { reason: 'removed_history_unverifiable' },
        });
      });

      it('uses a matching erase after removal in a later signed page without delivering it out of order', async () => {
        const server = new FakeSyncServer();
        server.pageBatches = 1;
        const f = await pinnedEraseFixture('after');
        const writer = (
          await client(server, 'till-B', { isScrubbed: (op) => op.id === f.placeholder.id })
        ).t;
        await writer.pushOnce(f.removed);
        await (await client(server, 'till-C')).t.pushOnce([f.erase]);
        const relay = await readerRelay(server, {
          licence: {
            ...withoutB,
            devices: [...withoutB.devices, listed('till-C', devC.publicKeyHex)],
          },
          removedBounds: [f.bound],
        });
        const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
        try {
          await runLedgerMigrations(db);
          const bus = await CommandBus.open(db, 'till-A', 'unenforced');
          const pages: string[][] = [];
          const engine = new SyncEngine(
            db,
            bus,
            'till-A',
            {
              ...relay,
              pull: async (...args) => {
                const page = await relay.pull(...args);
                pages.push(page.ops.map((op) => op.id));
                return page;
              },
            },
            { now: () => now },
          );
          expect(await engine.syncOnce()).toMatchObject({ inserted: 4, blocked: null });
          expect(pages).toEqual([f.removed.map((op) => op.id), [f.erase.id]]);
          expect(await bus.pendingScrubs()).toEqual([]);
          expect((await engine.position()).pullCursor).toBe(c(2));
        } finally {
          await db.destroy();
        }
      });

      it('checks a signed removal notice served alongside later erase evidence', async () => {
        const server = new FakeSyncServer();
        server.pageBatches = 1;
        const f = await pinnedEraseFixture('after');
        await (
          await client(server, 'till-B', { isScrubbed: (op) => op.id === f.placeholder.id })
        ).t.pushOnce(f.removed);
        await (await client(server, 'till-C')).t.pushOnce([f.erase]);
        const notice = signRemovalNotice(
          {
            v: 1,
            licenceId: TEST_TENANT,
            deviceId: 'till-C',
            pubKey: devC.publicKeyHex,
            lastSeq: f.erase.seq,
            lastHash: f.erase.hash,
            by: 'till-A',
            reason: 'lost',
            at: removedB(f.bound.lastHash).removedAt,
          },
          devA.secretKeyHex,
        );
        const fetch = server.fetch;
        server.fetch = async (request) => {
          const response = await fetch(request);
          const url = new URL(request.url);
          if (!url.pathname.endsWith('/pull') || url.searchParams.get('after') !== c(1))
            return response;
          return Response.json({ ...((await response.json()) as object), removals: [notice] });
        };
        const relay = await readerRelay(server, {
          licence: {
            ...withoutB,
            devices: [...withoutB.devices, listed('till-C', devC.publicKeyHex)],
          },
          removedBounds: [f.bound],
        });
        expect(await relay.pull(null, 30)).toMatchObject({
          ops: [],
          checkpoint: '0',
          historyIssue: { reason: 'removed_history_unverifiable' },
        });
      });

      it('keeps other verified witnesses when one author is later removed', async () => {
        const server = new FakeSyncServer();
        server.pageBatches = 2;
        const state = memoryStateStore();
        const f = await pinnedEraseFixture('after');
        const second = { ...f.erase, id: 'erase-by-d', deviceId: 'till-D' };
        const signedD = { ...second, hash: await computeOpHash(second) };
        await (
          await client(server, 'till-B', { isScrubbed: (op) => op.id === f.placeholder.id })
        ).t.pushOnce(f.removed);
        await (await client(server, 'till-C')).t.pushOnce([f.erase]);
        await (await client(server, 'till-D')).t.pushOnce([signedD]);
        const options = {
          licence: {
            ...withoutB,
            devices: [
              ...withoutB.devices,
              listed('till-C', devC.publicKeyHex),
              listed('till-D', devD.publicKeyHex),
            ],
          },
          removedBounds: [f.bound],
          state,
        };
        expect(await (await readerRelay(server, options)).pull(null, 1)).toMatchObject({
          ops: f.removed,
        });

        server.batches.splice(1);
        const notice = signRemovalNotice(
          {
            v: 1,
            licenceId: TEST_TENANT,
            deviceId: 'till-D',
            pubKey: devD.publicKeyHex,
            lastSeq: signedD.seq,
            lastHash: signedD.hash,
            by: 'till-A',
            reason: 'lost',
            at: removedB(f.bound.lastHash).removedAt,
          },
          devA.secretKeyHex,
        );
        const fetch = server.fetch;
        server.fetch = async (request) => {
          const response = await fetch(request);
          if (!new URL(request.url).pathname.endsWith('/pull')) return response;
          return Response.json({ ...((await response.json()) as object), removals: [notice] });
        };
        expect(await (await readerRelay(server, options)).pull(null, 1)).toMatchObject({
          ops: f.removed,
          cursor: c(1),
        });
      });

      it('does not use an erase whose later content does not verify to the signed batch end', async () => {
        const server = new FakeSyncServer();
        const f = await pinnedEraseFixture('after');
        const writer = (
          await client(server, 'till-B', { isScrubbed: (op) => op.id === f.placeholder.id })
        ).t;
        await writer.pushOnce(f.removed);
        const [sample] = await chain('till-C', 2, 1, f.erase.hash);
        // The returned batch contains a corrupt suffix after the erase.
        const later = { ...sample!, payload: { productId: 'fixture', name: 'Changed' } };
        await (await client(server, 'till-C')).t.pushOnce([f.erase, later]);
        const relay = await readerRelay(server, {
          licence: {
            ...withoutB,
            devices: [...withoutB.devices, listed('till-C', devC.publicKeyHex)],
          },
          removedBounds: [f.bound],
        });
        expect(await relay.pull(null, 30)).toMatchObject({
          ops: [],
          checkpoint: '0',
          historyIssue: { reason: 'removed_history_unverifiable' },
        });
      });

      it.each(['hash', 'previous link', 'digest'] as const)(
        'refuses an erase with a non-matching %s',
        async (mismatch) => {
          const server = new FakeSyncServer();
          const f = await pinnedEraseFixture('after', mismatch);
          const writer = (
            await client(server, 'till-B', {
              isScrubbed: (op) => op.id === f.placeholder.id,
            })
          ).t;
          await writer.pushOnce(f.removed);
          await (await client(server, 'till-C')).t.pushOnce([f.erase]);
          const relay = await readerRelay(server, {
            licence: {
              ...withoutB,
              devices: [...withoutB.devices, listed('till-C', devC.publicKeyHex)],
            },
            removedBounds: [f.bound],
          });
          expect(await relay.pull(null, 30)).toMatchObject({
            ops: [],
            checkpoint: '0',
            historyIssue: { reason: 'removed_history_unverifiable' },
          });
        },
      );

      it('refuses a matching erase signed by a device no longer listed', async () => {
        const server = new FakeSyncServer();
        const f = await pinnedEraseFixture('after');
        const writer = (
          await client(server, 'till-B', {
            isScrubbed: (op) => op.id === f.placeholder.id,
          })
        ).t;
        await writer.pushOnce(f.removed);
        await (await client(server, 'till-C')).t.pushOnce([f.erase]);
        const relay = await readerRelay(server, {
          formerDevices: [listed('till-C', devC.publicKeyHex)],
          removedBounds: [f.bound],
        });
        expect(await relay.pull(null, 30)).toMatchObject({
          ops: [],
          checkpoint: '0',
          historyIssue: { reason: 'removed_history_unverifiable' },
        });
      });

      it('refuses a link-only placeholder even when its own contents hash to the supplied value', async () => {
        const server = new FakeSyncServer();
        const [first] = await chain('till-B', 1, 1);
        const op = {
          ...first!,
          type: 'patient.upserted',
          payload: scrubbedUpsertPayload('pat-test', undefined),
        };
        const hashed = { ...op, hash: await computeOpHash(op) };
        await (await client(server, 'till-B')).t.pushOnce([hashed]);
        const relay = await readerRelay(server, {
          removedBounds: [{ ...removedB(hashed.hash), lastSeq: 1 }],
        });
        expect(await relay.pull(null, 30)).toMatchObject({
          ops: [],
          checkpoint: '0',
          historyIssue: { reason: 'removed_history_unverifiable' },
        });
      });

      it('checks the link between individually verified batches', async () => {
        const server = new FakeSyncServer();
        server.pageBatches = 1;
        const writer = (await client(server, 'till-B')).t;
        const prefix = await chain('till-B', 1, 1);
        const suffix = await chain('till-B', 2, 2, '1'.repeat(64));
        await writer.pushOnce(prefix);
        // Fixtures from two independent stores, each with its own valid range.
        const other = new FakeSyncServer();
        other.heads.set('till-B', 1);
        other.hashes.set('till-B', suffix[0]!.prevHash);
        await (await client(other, 'till-B')).t.pushOnce(suffix);
        server.batches.push({ ...other.batches[0]!, cursor: 2 });
        const relay = await readerRelay(server, { removedBounds: [removedB(suffix[1]!.hash)] });
        await expect(relay.pull(null, 30)).rejects.toMatchObject({
          message: 'Removed device history breaks the hash chain',
          before: '0',
        });
      });

      it('recomputes the content hash of the terminal op during the first pass', async () => {
        const server = new FakeSyncServer();
        const delivery = new FakeSyncServer();
        const ops = await chain('till-B', 1, 3);
        const bound = removedB(ops[2]!.hash);
        await (await client(delivery, 'till-B')).t.pushOnce(ops);
        ops[2]!.payload = { productId: 'test', name: 'Updated test fixture' };
        await (await client(server, 'till-B')).t.pushOnce(ops);
        const index = server.fetch;
        server.fetch = (request) =>
          new URL(request.url).pathname.endsWith('/pull')
            ? delivery.fetch(request)
            : index(request);
        const relay = await readerRelay(server, { removedBounds: [bound] });
        await expect(relay.pull(null, 30)).rejects.toMatchObject({
          message: 'Removed device history has an invalid content hash',
        });
      });

      it.each(['different hash', 'different content'] as const)(
        'rejects a delivery page with %s after verifying the indexed batches',
        async (difference) => {
          const indexed = new FakeSyncServer();
          const delivery = new FakeSyncServer();
          const ops = await chain('till-B', 1, 3);
          await (await client(indexed, 'till-B')).t.pushOnce(ops);
          const changed = { ...ops[0]!, payload: { name: 'Other test fixture' } };
          if (difference === 'different hash') changed.hash = await computeOpHash(changed);
          await (await client(delivery, 'till-B')).t.pushOnce([changed]);
          const fetch = indexed.fetch;
          indexed.fetch = (request) =>
            new URL(request.url).pathname.endsWith('/pull')
              ? delivery.fetch(request)
              : fetch(request);
          const relay = await readerRelay(indexed, { removedBounds: [removedB(ops[2]!.hash)] });
          await expect(relay.pull(null, 30)).rejects.toMatchObject({
            reason: { code: 'bad_batch' },
            message:
              difference === 'different hash'
                ? 'Removed device history differs from the verified chain'
                : 'Removed device history has an invalid content hash',
          });
        },
      );

      it('uses the exact local bound even when this relay stops short', async () => {
        const server = new FakeSyncServer();
        const ops = await chain('till-B', 1, 3);
        await (await client(server, 'till-B')).t.pushOnce(ops.slice(0, 1));
        const bound = removedB(ops[2]!.hash);
        const relay = await readerRelay(server, {
          removedBounds: [bound],
          formerDevices: [listed('till-B', devB.publicKeyHex)],
          hasHistoryBound: (device, seq, hash) =>
            Promise.resolve(
              device === bound.deviceId && seq === bound.lastSeq && hash === bound.lastHash,
            ),
        });
        expect(await relay.pull(null, 30)).toMatchObject({ ops: ops.slice(0, 1), cursor: c(1) });
        expect(server.requests.some((r) => r.path.includes('/held?'))).toBe(false);
      });

      it('resets a parked delivery cursor when the indexed range is gone in a new relay epoch', async () => {
        const advance = useRetryClock();
        const server = new FakeSyncServer();
        server.pageBatches = 1;
        const state = memoryStateStore();
        const removed = await history();
        const active = await history('till-D', 2);
        const live = (await client(server, 'till-D')).t;
        await live.pushOnce(active.slice(0, 1));
        await (await client(server, 'till-B')).t.pushOnce(removed.slice(0, 1));
        const relay = await readerRelay(server, {
          licence: {
            ...withoutB,
            devices: [...withoutB.devices, listed('till-D', devD.publicKeyHex)],
          },
          removedBounds: [removedB(removed[2]!.hash)],
          state,
        });
        expect(await relay.pull(null, 30)).toMatchObject({ cursor: c(1), ops: active.slice(0, 1) });
        expect(await relay.pull(c(1), 30)).toMatchObject({
          checkpoint: c(1),
          ops: [],
          historyIssue: { reason: 'removed_history_incomplete' },
        });
        const epoch = 'f'.repeat(16);
        server.wipe(epoch);
        await live.pushOnce(active);
        advance(1);
        expect(await relay.pull(c(1), 30)).toMatchObject({
          reset: true,
          cursor: `${epoch}:1`,
          ops: active,
        });
      });

      it('resumes the verified prefix when a new relay epoch regroups a range', async () => {
        const advance = useRetryClock();
        const server = new FakeSyncServer();
        const state = memoryStateStore();
        const ops = await history();
        const writer = (await client(server, 'till-B')).t;
        await writer.pushOnce(ops.slice(0, 1));
        const relay = await readerRelay(server, { removedBounds: [removedB(ops[2]!.hash)], state });
        expect(await relay.pull(null, 30)).toMatchObject({
          ops: [],
          historyIssue: { reason: 'removed_history_incomplete' },
        });
        const epoch = 'f'.repeat(16);
        server.wipe(epoch);
        await writer.pushOnce(ops);
        const from = server.requests.length;
        advance(1);
        expect(await relay.pull(null, 30)).toMatchObject({ ops, cursor: `${epoch}:1` });
        const calls = server.requests.slice(from).filter((r) => r.path.includes('/held?'));
        expect(
          calls.map((r) => new URL(r.path, 'https://sync.test').searchParams.get('seq')),
        ).toEqual(['2', '2']);
      });

      it('rechecks an incomplete prefix replaced in a new relay epoch', async () => {
        const advance = useRetryClock();
        const server = new FakeSyncServer();
        const state = memoryStateStore();
        const ops = await history();
        const writer = (await client(server, 'till-B')).t;
        await writer.pushOnce(await chain('till-B', 1, 1));
        const options = { removedBounds: [removedB(ops[2]!.hash)], state };
        const relay = await readerRelay(server, options);
        expect(await relay.pull(null, 30)).toMatchObject({
          ops: [],
          historyIssue: { reason: 'removed_history_incomplete' },
        });
        const epoch = 'f'.repeat(16);
        server.wipe(epoch);
        await writer.pushOnce(ops);
        advance(1);
        const restarted = await readerRelay(server, options);
        expect(await restarted.pull(null, 30)).toMatchObject({ ops, cursor: `${epoch}:1` });
      });

      it('checks two removals separately and holds later changes in relay order', async () => {
        const advance = useRetryClock();
        const server = new FakeSyncServer();
        server.pageBatches = 2;
        const b = await history();
        const cOps = await history('till-C');
        const active = await history('till-D', 2);
        const writerB = (await client(server, 'till-B')).t;
        const writerC = (await client(server, 'till-C')).t;
        const writerD = (await client(server, 'till-D')).t;
        await writerB.pushOnce(b.slice(0, 1));
        await writerC.pushOnce(cOps.slice(0, 1));
        await writerD.pushOnce(active.slice(0, 1));
        await writerC.pushOnce(cOps.slice(1));
        await writerD.pushOnce(active.slice(1));
        const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
        try {
          await runLedgerMigrations(db);
          const relay = await readerRelay(server, {
            state: memoryStateStore(),
            licence: {
              ...withoutB,
              devices: [...withoutB.devices, listed('till-D', devD.publicKeyHex)],
            },
            removedBounds: [
              removedB(b[2]!.hash),
              { ...removedB(cOps[2]!.hash), deviceId: 'till-C', pubKey: devC.publicKeyHex },
            ],
          });
          const engine = new SyncEngine(
            db,
            await CommandBus.open(db, 'till-A', 'unenforced'),
            'till-A',
            relay,
            { now: () => now },
          );
          expect(await engine.syncOnce()).toMatchObject({
            inserted: 0,
            blocked: { reason: 'removed_history_incomplete', deviceId: 'till-B' },
          });
          expect((await engine.position()).pullCursor).toBeNull();
          await writerB.pushOnce(b.slice(1));
          advance(1);
          expect(await engine.syncOnce()).toMatchObject({ inserted: 8, blocked: null });
          expect((await engine.position()).pullCursor).toBe(c(6));
        } finally {
          vi.useRealTimers();
          await db.destroy();
        }
      });

      it('delivers other devices at the relay head when no removed history is present', async () => {
        const server = new FakeSyncServer();
        const active = await chain('till-D', 1, 2);
        await (await client(server, 'till-D')).t.pushOnce(active);
        const relay = await readerRelay(server, {
          licence: {
            ...withoutB,
            devices: [...withoutB.devices, listed('till-D', devD.publicKeyHex)],
          },
          removedBounds: [removedB('f'.repeat(64))],
          hasHistoryBound: () => Promise.resolve(false),
        });
        const page = await relay.pull(null, 30);
        expect(page).toMatchObject({
          ops: active,
          cursor: c(1),
          more: false,
        });
        expect(page.historyIssue).toBeUndefined();
        expect(page.checkpoint).toBeUndefined();
      });

      it('finishes catch-up with a signed reset and rejects retired history from before the reset', async () => {
        const server = new FakeSyncServer();
        const active = await chain('till-D', 1, 2);
        await (await client(server, 'till-D')).t.pushOnce(active);
        const reset = signPharmacyHistoryReset(
          {
            id: crypto.randomUUID(),
            by: 'till-A',
            licenceId: TEST_TENANT,
            at: '2026-12-05T08:00:00.000Z',
            oldKid: 'f'.repeat(16),
          },
          devA.secretKeyHex,
        );
        const reader = await readerRelay(server, {
          licence: {
            ...withoutB,
            devices: [...withoutB.devices, listed('till-D', devD.publicKeyHex)],
          },
          removedBounds: [removedB('f'.repeat(64))],
          historyReset: reset,
        });
        const page = await reader.pull(null, 30);
        expect(page).toMatchObject({ ops: active, cursor: c(1), more: false });
        expect(page.historyIssue).toBeUndefined();
        await (await client(server, 'till-B')).t.pushOnce(await history('till-B', 1));
        await expect(reader.pull(page.cursor, 30)).rejects.toMatchObject({
          reason: { code: 'unknown_device' },
        });
      });

      it('holds a stock receipt until its removed-device product can be delivered first', async () => {
        const advance = useRetryClock();
        const server = new FakeSyncServer();
        server.pageBatches = 2;
        const ops = await history();
        const writer = (await client(server, 'till-B')).t;
        await writer.pushOnce(ops.slice(0, 1));
        const author = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
        const receiver = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
        try {
          await runLedgerMigrations(author);
          await runLedgerMigrations(receiver);
          const bus = await CommandBus.open(author, 'till-D', 'unenforced');
          await bus.ingestRemoteOps([ops[0]!], now);
          const dependent = await bus.dispatch(
            {
              type: 'batch.received',
              payload: {
                productId: 'p-till-B-1',
                batchId: 'received',
                batchNo: 'TEST-1',
                expiryDate: '2029-01-31',
                costPerBaseUnit: 100,
                receivedAt: new Date(now + 1_000).toISOString(),
                qtyBase: 10,
                movementId: 'movement',
              },
            },
            {
              tenantId: 'ten-local',
              branchId: 'br-1',
              deviceId: 'till-D',
              actorUserId: 'user-1',
              nowMs: now + 1_000,
            },
          );
          await (await client(server, 'till-D')).t.pushOnce([dependent]);
          const relay = await readerRelay(server, {
            state: memoryStateStore(),
            licence: {
              ...withoutB,
              devices: [...withoutB.devices, listed('till-D', devD.publicKeyHex)],
            },
            removedBounds: [removedB(ops[2]!.hash)],
          });
          const engine = new SyncEngine(
            receiver,
            await CommandBus.open(receiver, 'till-A', 'unenforced'),
            'till-A',
            relay,
            { now: () => now + 1_000 },
          );
          expect(await engine.syncOnce()).toMatchObject({
            inserted: 0,
            blocked: { reason: 'removed_history_incomplete' },
          });
          expect(await receiver.selectFrom('products').select('id').execute()).toEqual([]);
          expect(await receiver.selectFrom('batches').select('id').execute()).toEqual([]);
          expect(await receiver.selectFrom('ops').select('id').execute()).toEqual([]);
          await writer.pushOnce(ops.slice(1));
          advance(1);
          expect(await engine.syncOnce()).toMatchObject({ inserted: 4, blocked: null });
          expect(
            await receiver
              .selectFrom('products')
              .select('id')
              .where('id', '=', 'p-till-B-1')
              .execute(),
          ).toEqual([{ id: 'p-till-B-1' }]);
          expect(await receiver.selectFrom('batches').select('id').execute()).toEqual([
            { id: 'received' },
          ]);
        } finally {
          vi.useRealTimers();
          await Promise.all([author.destroy(), receiver.destroy()]);
        }
      });

      it('lets a busy history pass the old cap and gives a clear finding at the new cap', async () => {
        const server = new FakeSyncServer();
        const ops = await chain('till-B', 1, 1);
        await (await client(server, 'till-B')).t.pushOnce(ops);
        const bound = removedB('f'.repeat(64));
        const busy = await readerRelay(server, { removedBounds: [{ ...bound, lastSeq: 100_001 }] });
        expect(await busy.pull(null, 30)).toMatchObject({
          ops: [],
          historyIssue: { reason: 'removed_history_incomplete' },
        });
        const excessive = await readerRelay(server, {
          removedBounds: [{ ...bound, lastSeq: 5_000_001 }],
        });
        expect(await excessive.pull(null, 30)).toMatchObject({
          ops: [],
          historyIssue: {
            reason: 'removed_history_limit',
            message: expect.stringMatching(/limit/i),
          },
        });
      });

      it('stores the proof in bounded hash ranges across batches', async () => {
        const advance = useRetryClock();
        try {
          const server = new FakeSyncServer();
          server.pageBatches = 1;
          const state = memoryStateStore();
          const ops = await chain('till-B', 1, 600);
          const writer = (await client(server, 'till-B')).t;
          await writer.pushOnce(ops.slice(0, 300));
          const options = { removedBounds: [{ ...removedB(ops[599]!.hash), lastSeq: 600 }], state };
          const relay = await readerRelay(server, options);
          expect(await relay.pull(null, 500)).toMatchObject({
            ops: [],
            historyIssue: { reason: 'removed_history_incomplete' },
          });
          await writer.pushOnce(ops.slice(300));
          advance(1);

          const restarted = await readerRelay(server, options);
          expect(await restarted.pull(null, 500)).toMatchObject({
            ops: ops.slice(0, 300),
            cursor: c(1),
            more: true,
          });
          const ranges = [...state.data.entries()]
            .filter(([key]) => key.startsWith('removed-history:') && key.includes(':range:'))
            .map(([, value]) => value.split(','));
          expect(ranges.flat()).toEqual(ops.map((op) => op.hash));
          expect(ranges.every((hashes) => hashes.length <= 500)).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      });

      it('caps lookups per pull and resumes the first pass after a restart', async () => {
        const server = new FakeSyncServer();
        server.pageBatches = 2;
        const state = memoryStateStore();
        const ops = await chain('till-B', 1, 18);
        const writer = (await client(server, 'till-B')).t;
        for (const op of ops) await writer.pushOnce([op]);
        const options = { removedBounds: [{ ...removedB(ops[17]!.hash), lastSeq: 18 }], state };
        const relay = await readerRelay(server, options);
        expect(await relay.pull(null, 30)).toMatchObject({
          ops: [],
          historyIssue: { reason: 'removed_history_checking' },
        });
        const n = server.requests.length;
        const restarted = await readerRelay(server, options);
        expect(await restarted.pull(null, 30)).toMatchObject({
          ops: ops.slice(0, 2),
          cursor: c(2),
          more: true,
        });
        const lookups = server.requests.slice(n).filter((r) => r.path.includes('/held?'));
        expect(
          lookups.map((r) => new URL(r.path, 'https://sync.test').searchParams.get('seq')),
        ).toEqual(['17', '18']);
      });
    },
  );

  it('reports a fork when the one overlapped op has a different hash at the same id and link', async () => {
    const server = new FakeSyncServer();
    const ops = await chain('till-A', 1, 3);
    const first = { ...ops[0]!, payload: { name: 'Different test fixture' } };
    const hash = await computeOpHash(first);
    const other = [{ ...first, hash }, ...(await chain('till-A', 2, 2, hash))];
    await (await client(server, 'till-A')).t.pushOnce(other);
    expect(await (await client(server, 'till-A')).t.pushOnce(ops.slice(0, 1))).toMatchObject({
      conflict: 'fork',
    });
  });

  it.each(['intact', 'erased'] as const)(
    'accepts an own %s resend across forty stored batches using one lookup',
    async (variant) => {
      const server = new FakeSyncServer();
      const ops = await chain('till-A', 1, 40);
      if (variant === 'erased') {
        const anchor = ops[29]!;
        const createdAt = '2026-12-01T08:00:00.000Z';
        const original = {
          ...anchor,
          type: 'patient.upserted',
          payload: { patientId: 'pat-test', createdAt, fields: { name: 'Test patient' } },
        };
        const hash = await computeOpHash(original);
        ops[29] = { ...original, payload: scrubbedUpsertPayload('pat-test', createdAt), hash };
        ops.splice(30, 10, ...(await chain('till-A', 31, 10, hash)));
      }
      const opts = { isScrubbed: (op: ChainedSyncOp) => variant === 'erased' && op.seq === 30 };
      const writer = (await client(server, 'till-A', opts)).t;
      for (const op of ops) {
        expect(await writer.pushOnce([op])).toEqual({ acceptedSeq: op.seq });
      }
      const restarted = (await client(server, 'till-A', opts)).t;
      const n = server.requests.length;
      expect(await restarted.pushOnce(ops.slice(0, 30))).toEqual({ acceptedSeq: 40 });
      expect(server.requests.slice(n).filter((r) => r.path.includes('/held?'))).toEqual([
        { method: 'GET', path: '/v1/sync/held?seq=30', device: 'till-A' },
      ]);
      expect(server.batches).toHaveLength(40);
    },
  );

  it('reports the general pull-page limit independently of removed history', async () => {
    const server = new FakeSyncServer();
    server.pageBatches = SYNC_LIMITS.pullPageBatches + 1;
    const ops = await chain('till-B', 1, server.pageBatches);
    const writer = (await client(server, 'till-B')).t;
    for (const op of ops) await writer.pushOnce([op]);
    const reader = (await client(server, 'till-A')).t;
    await expect(reader.pullPage(null)).rejects.toMatchObject({
      reason: { code: 'pull_page_limit' },
      before: '0',
    });
  });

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

  it('polls every 5 minutes once the device has been left alone for 10, and speeds up again (R2-P7)', async () => {
    const server = new FakeSyncServer();
    let clock = 1_000_000;
    let quiet = 11 * 60_000;
    const a = await client(server, 'till-A', {
      sleepsAllowed: 10,
      now: () => clock,
      onSleep: (ms) => {
        clock += ms;
      },
      quietMs: () => quiet,
    });
    const waits = () => server.requests.filter((r) => r.path.startsWith('/v1/sync/wait')).length;
    const stop = a.t.subscribe(() => undefined);
    await until(() => a.sleeps.length >= 11);
    // Asked at 0, 5 and 10 minutes; the minute's sleep goes on in between.
    expect(waits()).toBe(3);
    expect(new Set(a.sleeps)).toEqual(new Set([POLL_IDLE_MS]));
    stop();

    // Someone uses the device: back to every minute.
    const b = await client(server, 'till-B', {
      sleepsAllowed: 4,
      now: () => clock,
      onSleep: (ms) => {
        clock += ms;
        quiet = 0;
      },
      quietMs: () => quiet,
    });
    const before = waits();
    const stopB = b.t.subscribe(() => undefined);
    await until(() => b.sleeps.length >= 5);
    expect(waits() - before).toBe(5);
    stopB();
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
