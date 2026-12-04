import { createDeviceProof, generateDeviceKeyPair, type LicenceDevice } from '@dawa/licensing';
import { describe, expect, it } from 'vitest';
import type { ChainedSyncOp } from '../index.js';
import { newSyncKey } from './crypto.js';
import { SYNC_LICENCE_HEADER, fromB64u } from './protocol.js';
import { FakeSyncServer, TEST_TENANT, chain } from './testkit.js';
import {
  SyncBatchError,
  SyncHttpError,
  createCloudTransport,
  memoryStateStore,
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

async function client(
  server: FakeSyncServer,
  deviceId: 'till-A' | 'till-B',
  over: {
    state?: ReturnType<typeof memoryStateStore>;
    webSocket?: (url: string) => WebSocketLike;
    readOwnOps?: (after: number, limit: number) => Promise<ChainedSyncOp[]>;
    syncKey?: Uint8Array;
  } = {},
): Promise<{
  t: CloudSyncTransport;
  sleeps: number[];
  state: ReturnType<typeof memoryStateStore>;
}> {
  const sleeps: number[] = [];
  const state = over.state ?? memoryStateStore();
  const t = createCloudTransport({
    baseUrl: 'https://sync.test',
    state,
    fetch: server.fetch,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    random: () => 0.5,
    autoRetry: false,
    ...(over.webSocket ? { webSocket: over.webSocket } : {}),
  });
  const keys = deviceId === 'till-A' ? devA : devB;
  await t.init({
    syncKey: over.syncKey ?? SYNC_KEY,
    licenceJson: LICENCE_JSON,
    licence: LICENCE,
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
    expect(pulled.cursor).toBe('2');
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

  it('queues offline, survives a restart, and flushes later', async () => {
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
    // The app restarts: a new transport on the same state still has the queue.
    server.offline = false;
    const again = await client(server, 'till-A', { state });
    expect(await again.t.flush()).toEqual({ acceptedUpTo: '6', queued: 0 });
    expect(server.heads.get('till-A')).toBe(6);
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
    await b.t.commitCursor('7');
    await b.t.commitCursor('3');
    expect(await b.t.savedCursor()).toBe('7');
    expect((await pullAll(b.t, '5')).ops.map((o) => o.seq)).toEqual([6, 7]);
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
      expect((e as SyncBatchError).cursor).toBe('2');
      expect((e as SyncBatchError).before).toBe('1');
    }
    // A device with another sync key is told so, not "damaged".
    const wrong = await client(server, 'till-B', { syncKey: newSyncKey() });
    await expect(pullAll(wrong.t, null)).rejects.toMatchObject({ reason: { code: 'wrong_key' } });
  });

  it('stores and fetches encrypted blobs', async () => {
    const server = new FakeSyncServer();
    const a = await client(server, 'till-A');
    const b = await client(server, 'till-B');
    const data = new TextEncoder().encode('made-up snapshot for a new till');
    await a.t.putBlob('snapshot/till-A', data);
    expect(new TextDecoder().decode(server.blobs.get('snapshot/till-A'))).not.toContain('made-up');
    expect(await b.t.getBlob('snapshot/till-A')).toEqual(data);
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
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('signs a WebSocket in with a ticket and reports new cursors once', async () => {
    const server = new FakeSyncServer();
    const { made, factory } = fakeSockets();
    const a = await client(server, 'till-A', { webSocket: factory });
    const got: string[] = [];
    const stop = a.t.subscribe((c) => got.push(c));
    await tick();
    const ws = made[0];
    if (!ws) throw new Error('no socket');
    expect(ws.url).toMatch(/^wss:\/\/sync\.test\/v1\/sync\/ws\?t=lic_SYNCTEST0001&ticket=/);
    ws.onopen?.({});
    ws.onmessage?.({ data: JSON.stringify({ op: 'ready', cursor: '0' }) });
    ws.onmessage?.({ data: JSON.stringify({ op: 'new', cursor: '3' }) });
    ws.onmessage?.({ data: JSON.stringify({ op: 'new', cursor: '3' }) });
    ws.onmessage?.({ data: 'garbage' });
    ws.onmessage?.({ data: JSON.stringify({ op: 'new', cursor: '4' }) });
    expect(got).toEqual(['3', '4']);
    stop();
  });

  it('falls back to long-polling after the socket keeps failing', async () => {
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
      for (let n = 0; n < 20 && made.length <= i; n++) await tick();
      made[i]?.onclose?.({});
    }
    for (let i = 0; i < 10 && got.length === 0; i++) await tick();
    expect(made).toHaveLength(3);
    expect(got).toEqual(['1']);
    expect(server.requests.some((r) => r.path.startsWith('/v1/sync/wait?after=0'))).toBe(true);
  });
});
