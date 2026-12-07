/**
 * The hub PC proxies a phone's own cloud pushes (ADR-027 §5, LAN5): only the PC has internet. Real
 * ledgers and engines, the real cloud transport, a real `LanHub` reached over framed channels, and
 * the cloud's wire contract in memory (`FakeSyncServer`). Made-up data only.
 */
import { createDeviceProof } from '@dawa/licensing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SYNC_LICENCE_HEADER, SYNC_PATHS, toB64u } from '../cloud/protocol.js';
import { FakeSyncServer } from '../cloud/testkit.js';
import {
  asOpRelay,
  createCloudTransport,
  memoryStateStore,
  type CloudSyncTransport,
} from '../cloud/transport.js';
import { deriveSyncKeys, newSyncKey } from '../cloud/crypto.js';
import { SyncEngine } from '../engine.js';
import { lanBaseUrl, memoryHubStore, memoryMarks } from './hub.js';
import { NotProxiedError, lanProxyFetch } from './proxy-client.js';
import { LAN_PROXY_PREFIX, checkCloudOrigin, proxiedTarget } from './proxy.js';
import { lanClient, testPharmacy, type TestDevice, type TestPharmacy } from './testkit.js';
import {
  HUB_ID,
  Switchable,
  T0,
  closeTills,
  newHub,
  openShift,
  roundAll,
  seed,
  sell,
  stock,
  till,
  type Till,
} from './tills.testkit.js';

afterEach(closeTills);
vi.setConfig({ testTimeout: 60_000 });

const CLOUD = 'https://cloud.test';

/** A cloud transport for `device` (the cloud's own proofs) whose requests go through `fetch`. */
async function cloudTransport(
  ph: TestPharmacy,
  device: TestDevice,
  fetch: (r: Request) => Promise<Response>,
): Promise<CloudSyncTransport> {
  const licence = ph.licence();
  const t = createCloudTransport({
    baseUrl: CLOUD,
    state: memoryStateStore(),
    fetch,
    sleep: () => Promise.resolve(),
    maxAttempts: 1,
    autoRetry: false,
  });
  await t.init({
    syncKey: ph.syncKey,
    licenceJson: JSON.stringify(licence),
    licence,
    deviceId: device.deviceId,
    signer: (purpose, bind) =>
      Promise.resolve(
        createDeviceProof({
          deviceId: device.deviceId,
          secretKeyHex: device.secretKeyHex,
          licenceId: licence.licenceId,
          purpose,
          nowMs: Date.now(),
          bind,
        }),
      ),
  });
  return t;
}

interface Phone {
  t: Till;
  /** The phone's cloud engine: direct to the internet (which it does not have). */
  cloud: SyncEngine;
  /** The same cloud, through the hub PC's proxy. */
  proxied: ReturnType<typeof asOpRelay>;
}

async function setUp() {
  const ph = await testPharmacy(['dev-pc', 'dev-phone']);
  const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
  const server = new FakeSyncServer();
  /** What reached the cloud from the hub PC. */
  const upstream: Request[] = [];
  const hub = new Switchable(
    newHub(ph, {
      proxy: {
        cloudBaseUrl: CLOUD,
        fetch: (r) => {
          upstream.push(r.clone());
          return server.fetch(r);
        },
      },
    }),
  );
  const nowhere = new Switchable(newHub(ph));
  nowhere.up = false;
  const pc = await till(ph, pcKey, hub, nowhere);
  const t = await till(ph, phoneKey, hub, nowhere, T0 + 111);
  let phoneOnline = false;
  const direct = await cloudTransport(ph, phoneKey, (r) =>
    phoneOnline ? server.fetch(r) : Promise.reject(new TypeError('fetch failed')),
  );
  const through = await cloudTransport(ph, phoneKey, lanProxyFetch(HUB_ID, t.connection));
  const phone: Phone = {
    t,
    cloud: new SyncEngine(t.db, t.bus, phoneKey.deviceId, asOpRelay(direct), {
      pushBatch: 4,
      pageSize: 6,
      now: () => t.clockMs,
      replay: 'now',
    }),
    proxied: asOpRelay(through),
  };
  await seed(pc);
  await openShift(pc);
  await roundAll([pc, t], 'lan');
  await roundAll([pc, t], 'lan');
  await openShift(t);
  for (let i = 0; i < 5; i++) await sell(t, 'prod-a', 1);
  await roundAll([pc, t], 'lan'); // the phone's channel has passed its challenge
  return {
    ph,
    server,
    upstream,
    hub,
    pc,
    phone,
    setPhoneOnline: (v: boolean) => {
      phoneOnline = v;
    },
  };
}

const ownHead = (server: FakeSyncServer, device: string) => server.heads.get(device) ?? 0;

describe('the hub PC proxies a phone’s own pushes (ADR-027 §5)', () => {
  it('only the PC has internet: the phone’s own changes reach the cloud through it, provisionally, then are confirmed directly', async () => {
    const { server, upstream, phone, setPhoneOnline } = await setUp();
    const waiting = await phone.cloud.pendingCount();
    expect(waiting).toBeGreaterThan(5);
    await expect(phone.cloud.syncOnce()).rejects.toThrow(/reached/);

    const r = await phone.cloud.pushThrough(phone.proxied);
    expect(r).toEqual({ sent: waiting, done: true });
    expect(ownHead(server, 'dev-phone')).toBe(waiting);
    // P1: pushes only, to the PC's own cloud origin; never a pull or anything else.
    expect(upstream.length).toBeGreaterThan(0);
    for (const req of upstream) {
      const u = new URL(req.url);
      expect(u.origin).toBe(CLOUD);
      expect([SYNC_PATHS.push, SYNC_PATHS.held]).toContain(u.pathname);
    }
    // P2: provisional. "Waiting" still counts them until a direct round confirms them.
    expect(await phone.cloud.pendingCount()).toBe(waiting);
    expect(await phone.cloud.provisionalCount()).toBe(waiting);

    // Nothing new: the next proxied push sends nothing again.
    const before = upstream.length;
    expect(await phone.cloud.pushThrough(phone.proxied)).toEqual({ sent: 0, done: true });
    expect(upstream.length).toBe(before);

    // A sale later goes the same way, from where the proxy left off.
    await sell(phone.t, 'prod-a', 1);
    expect(await phone.cloud.pushThrough(phone.proxied)).toEqual({ sent: 1, done: true });

    // The phone's own internet comes back: the direct round confirms from the cloud's real head.
    setPhoneOnline(true);
    const direct = await phone.cloud.syncOnce();
    expect(direct.blocked).toBeNull();
    // Confirmed now; the cloud held all of it, so nothing went up twice (checked below).
    expect(direct.pushed).toBe(waiting + 1);
    expect(await phone.cloud.pendingCount()).toBe(0);
    expect(await phone.cloud.provisionalCount()).toBe(0);
    expect(ownHead(server, 'dev-phone')).toBe(waiting + 1);
    // Each op went up once: the batches cover the chain without overlap.
    const mine = server.batches.filter((b) => b.d === 'dev-phone').sort((a, b) => a.f - b.f);
    let next = 1;
    for (const b of mine) {
      expect(b.f).toBe(next);
      next = b.to + 1;
    }
    expect(next).toBe(waiting + 2);
  });

  it('a hub that says "accepted" without sending anything: the direct round sends it all (P2)', async () => {
    const { server, upstream, hub, phone, setPhoneOnline } = await setUp();
    const waiting = await phone.cloud.pendingCount();
    hub.through = (r, send) =>
      new URL(r.url).pathname === `${LAN_PROXY_PREFIX}/push`
        ? Promise.resolve(Response.json({ high: 10_000, duplicate: false }))
        : send(r);
    const r = await phone.cloud.pushThrough(phone.proxied);
    // A mark past this device's own chain is not believed.
    expect(r.done).toBe(false);
    hub.through = async (r, send) => {
      if (new URL(r.url).pathname !== `${LAN_PROXY_PREFIX}/push`) return send(r);
      // "Accepted up to the end of what was sent", sending nothing.
      const sealed = new Uint8Array(await r.arrayBuffer());
      expect(sealed.length).toBeGreaterThan(0);
      return Response.json({ high: 4, duplicate: false });
    };
    expect((await phone.cloud.pushThrough(phone.proxied)).sent).toBeGreaterThan(0);
    expect(upstream.length).toBe(0);
    expect(ownHead(server, 'dev-phone')).toBe(0);
    expect(await phone.cloud.pendingCount()).toBe(waiting);

    setPhoneOnline(true);
    expect((await phone.cloud.syncOnce()).blocked).toBeNull();
    expect(ownHead(server, 'dev-phone')).toBe(waiting);
    expect(await phone.cloud.pendingCount()).toBe(0);
  });

  it('refusals through the proxy are only "not delivered": no block, nothing thrown, nothing locked', async () => {
    const { hub, phone, setPhoneOnline, server } = await setUp();
    const waiting = await phone.cloud.pendingCount();
    const answers = [
      { status: 423, error: { code: 'device_removed', message: 'removed', notice: { x: 1 } } },
      { status: 409, error: { code: 'fork', message: 'fork', high: 3, highHash: 'ab'.repeat(32) } },
      { status: 409, error: { code: 'seq_gap', message: 'gap', high: 0 } },
      { status: 409, error: { code: 'wrong_key', message: 'key' } },
      { status: 409, error: { code: 'erased_op', message: 'erased' } },
      { status: 423, error: { code: 'device_paused', message: 'paused' } },
      { status: 503, error: { code: 'server', message: 'down' } },
    ];
    for (const a of answers) {
      hub.through = (r, send) =>
        new URL(r.url).pathname.startsWith(LAN_PROXY_PREFIX)
          ? Promise.resolve(Response.json({ error: a.error }, { status: a.status }))
          : send(r);
      expect(await phone.cloud.pushThrough(phone.proxied)).toEqual({ sent: 0, done: false });
      expect(await phone.cloud.pendingCount()).toBe(waiting);
    }
    // The PC switched off half way: the same.
    hub.through = (r, send) => send(r);
    hub.up = false;
    expect(await phone.cloud.pushThrough(phone.proxied)).toEqual({ sent: 0, done: false });
    // Directly, the cloud takes it all: none of that was its word.
    setPhoneOnline(true);
    expect((await phone.cloud.syncOnce()).blocked).toBeNull();
    expect(ownHead(server, 'dev-phone')).toBe(waiting);
  });

  it('a made-up "accepted" on one route does not stop pushes through another (review N2)', async () => {
    const { ph, server, hub, phone } = await setUp();
    const phoneKey = ph.devices[1] as TestDevice;
    const waiting = await phone.cloud.pendingCount();
    // The hub answers "accepted up to the end" to every push, sending nothing.
    hub.through = (r, send) =>
      new URL(r.url).pathname === `${LAN_PROXY_PREFIX}/push`
        ? Promise.resolve(Response.json({ high: waiting, duplicate: false }))
        : send(r);
    expect(await phone.cloud.pushThrough(phone.proxied)).toMatchObject({ done: true });
    expect(ownHead(server, 'dev-phone')).toBe(0);
    // The same route keeps its word (nothing new to send through it)...
    hub.through = (r, send) => send(r);
    expect(await phone.cloud.pushThrough(phone.proxied)).toEqual({ sent: 0, done: true });
    expect(ownHead(server, 'dev-phone')).toBe(0);
    // ...but another route (a new connection, or another hub) starts from the confirmed position.
    const again = asOpRelay(
      await cloudTransport(ph, phoneKey, lanProxyFetch(HUB_ID, phone.t.connection)),
    );
    expect(await phone.cloud.pushThrough(again)).toEqual({ sent: waiting, done: true });
    expect(ownHead(server, 'dev-phone')).toBe(waiting);
  });

  it('a proxied push waits for a direct round in progress (they never run at once)', async () => {
    const { phone, setPhoneOnline, server } = await setUp();
    setPhoneOnline(true);
    const direct = phone.cloud.syncOnce();
    const proxied = phone.cloud.pushThrough(phone.proxied);
    expect((await direct).blocked).toBeNull();
    // By the time it ran, the direct round had sent everything.
    expect(await proxied).toEqual({ sent: 0, done: true });
    expect(await phone.cloud.provisionalCount()).toBe(0);
    expect(await phone.cloud.pendingCount()).toBe(0);
    expect(ownHead(server, 'dev-phone')).toBeGreaterThan(5);
  });

  it('a relay of another engine is refused', async () => {
    const { phone, pc } = await setUp();
    await expect(phone.cloud.pushThrough({ ...phone.proxied, relayId: 'r-other' })).rejects.toThrow(
      /not this engine/,
    );
    expect(pc.id).toBe('dev-pc');
  });
});

describe('what the hub passes on, and what it refuses (P1, P4)', () => {
  /** A hub whose channel challenge is known, proven by one LAN request, and a recording cloud. */
  async function provenHub(opts: { proxy?: boolean } = {}) {
    const ph = await testPharmacy(['dev-pc', 'dev-phone']);
    const phoneKey = ph.devices[1] as TestDevice;
    const server = new FakeSyncServer();
    const upstream: Request[] = [];
    const hub = newHub(ph, {
      randomHex: (n) => 'ab'.repeat(n),
      ...(opts.proxy === false
        ? {}
        : {
            proxy: {
              cloudBaseUrl: CLOUD,
              fetch: (r: Request) => {
                upstream.push(r.clone());
                return server.fetch(r);
              },
            },
          }),
    });
    const challenge = 'ab'.repeat(16);
    const viaHub = (r: Request) => hub.handle(r, { challenge });
    const prove = async () => {
      const lan = await lanClient(hub, ph, phoneKey);
      await lan.heads();
    };
    const proxiedFor = async (
      device: TestDevice,
      p: TestPharmacy = ph,
      change: (r: Request) => Request | Promise<Request> = (r) => r,
    ) =>
      asOpRelay(
        await cloudTransport(
          p,
          device,
          lanProxyFetch(HUB_ID, { fetch: async (r) => viaHub(await change(r)) }),
        ),
      );
    return { ph, phoneKey, hub, server, upstream, challenge, viaHub, prove, proxiedFor };
  }

  const ops = async (device: string, n = 2) =>
    (await import('../cloud/testkit.js')).chain(device, 1, n);

  it('passes on exactly the phone’s own push: its four headers, to the PC’s cloud origin, nothing added', async () => {
    const { phoneKey, upstream, server, prove, proxiedFor } = await provenHub();
    await prove();
    const relay = await proxiedFor(phoneKey);
    const r = await relay.push('dev-phone', await ops('dev-phone'));
    expect(r).toEqual({ acceptedSeq: 2 });
    expect(server.heads.get('dev-phone')).toBe(2);
    expect(upstream).toHaveLength(1);
    const req = upstream[0] as Request;
    expect(req.url).toBe(`${CLOUD}${SYNC_PATHS.push}`);
    expect(req.method).toBe('POST');
    const names: string[] = [];
    req.headers.forEach((_v, k) => names.push(k));
    expect(names.sort()).toEqual(
      ['content-type', 'x-dawa-device', 'x-dawa-kid', 'x-dawa-licence'].sort(),
    );
  });

  it('passes on over a channel only the pushes of the device that proved it (review N1)', async () => {
    const { ph, upstream, prove, proxiedFor } = await provenHub();
    await prove(); // proved by the phone
    const pc = ph.devices[0] as TestDevice;
    // The PC's own signed push, sent over the phone's channel: refused, nothing goes up.
    const relay = await proxiedFor(pc);
    await expect(relay.push('dev-pc', await ops('dev-pc'))).rejects.toMatchObject({
      status: 403,
      code: 'wrong_device',
    });
    expect(upstream).toHaveLength(0);
  });

  it('refuses before anything goes up: an unproven channel, a hub without the proxy', async () => {
    const a = await provenHub();
    const relay = await a.proxiedFor(a.phoneKey);
    await expect(relay.push('dev-phone', await ops('dev-phone'))).rejects.toMatchObject({
      status: 403,
    });
    expect(a.upstream).toHaveLength(0);

    const b = await provenHub({ proxy: false });
    await b.prove();
    const relayB = await b.proxiedFor(b.phoneKey);
    await expect(relayB.push('dev-phone', await ops('dev-phone'))).rejects.toMatchObject({
      status: 404,
    });
  });

  it('refuses another pharmacy, another sync key, and a request that is not what was signed', async () => {
    const { ph, phoneKey, upstream, prove, proxiedFor } = await provenHub();
    await prove();
    // Another pharmacy (its own licence, its own vendor key): not this hub's.
    const other = await testPharmacy(['dev-x'], 'lic_LANTEST0002');
    const otherRelay = await proxiedFor(other.devices[0] as TestDevice, other);
    await expect(otherRelay.push('dev-x', await ops('dev-x'))).rejects.toMatchObject({
      status: 401,
    });
    // This vendor, another licence id.
    const sibling = {
      ...ph,
      licence: (o: Parameters<TestPharmacy['licence']>[0] = {}) =>
        ph.licence({ ...o, licenceId: 'lic_LANTEST0003' }),
    };
    const siblingRelay = await proxiedFor(phoneKey, sibling);
    await expect(siblingRelay.push('dev-phone', await ops('dev-phone'))).rejects.toMatchObject({
      status: 403,
      code: 'wrong_tenant',
    });
    // The right licence, under another key id.
    const rekeyed = await proxiedFor(phoneKey, ph, (r) => {
      const h = new Headers(r.headers);
      h.set('x-dawa-kid', 'k'.repeat(16));
      return new Request(r, { headers: h });
    });
    await expect(rekeyed.push('dev-phone', await ops('dev-phone'))).rejects.toMatchObject({
      status: 409,
      code: 'wrong_key',
    });
    // A body changed after signing.
    const changed = await proxiedFor(phoneKey, ph, async (r) => {
      const b = new Uint8Array(await r.arrayBuffer());
      b[b.length - 1] = (b[b.length - 1] ?? 0) ^ 1;
      return new Request(r.url, { method: r.method, headers: r.headers, body: b });
    });
    await expect(changed.push('dev-phone', await ops('dev-phone'))).rejects.toMatchObject({
      status: 401,
    });
    expect(upstream).toHaveLength(0);
  });

  it('passes on nothing but push and held (P1): pulls, heads and look-alike paths are refused', async () => {
    const { ph, phoneKey, upstream, prove, viaHub } = await provenHub();
    await prove();
    const licence = toB64u(new TextEncoder().encode(JSON.stringify(ph.licence())));
    const paths = [
      ['GET', `${LAN_PROXY_PREFIX}/pull?after=0`],
      ['GET', `${LAN_PROXY_PREFIX}/heads`],
      ['GET', `${LAN_PROXY_PREFIX}/held?seq=1&own=1`],
      ['GET', `${LAN_PROXY_PREFIX}/held?seq=0`],
      ['POST', `${LAN_PROXY_PREFIX}/push?to=https://elsewhere.test`],
      ['GET', `${LAN_PROXY_PREFIX}/push`],
      ['POST', `${LAN_PROXY_PREFIX}/%70ush`],
      ['POST', `${LAN_PROXY_PREFIX}/removal`],
      ['POST', `${LAN_PROXY_PREFIX}/licence`],
      ['GET', `${LAN_PROXY_PREFIX}/ws`],
      ['POST', `${LAN_PROXY_PREFIX}/push/`],
      ['POST', `${LAN_PROXY_PREFIX}//push`],
    ];
    for (const [method, path] of paths) {
      const res = await viaHub(
        new Request(`${lanBaseUrl(HUB_ID)}${path}`, {
          method,
          headers: { [SYNC_LICENCE_HEADER]: licence },
          ...(method === 'POST' ? { body: new Uint8Array(4) } : {}),
        }),
      );
      expect([404, 405], `${method} ${path}`).toContain(res.status);
    }
    expect(upstream).toHaveLength(0);
    expect(phoneKey.deviceId).toBe('dev-phone');
  });

  it('a phone’s own proxy fetch sends nothing but push and held', async () => {
    const sent: Request[] = [];
    const f = lanProxyFetch(HUB_ID, {
      fetch: (r) => {
        sent.push(r);
        return Promise.resolve(Response.json({}));
      },
    });
    for (const [m, p] of [
      ['GET', '/v1/sync/pull?after=0'],
      ['GET', '/v1/sync/heads'],
      ['POST', '/v1/sync/removal'],
      ['POST', '/v1/sync/ticket'],
      ['GET', '/v1/sync/push'],
    ] as const) {
      await expect(f(new Request(`${CLOUD}${p}`, { method: m }))).rejects.toBeInstanceOf(
        NotProxiedError,
      );
    }
    await f(new Request(`${CLOUD}/v1/sync/held?seq=3`));
    expect(sent.map((r) => new URL(r.url).pathname + new URL(r.url).search)).toEqual([
      `${LAN_PROXY_PREFIX}/held?seq=3`,
    ]);
  });

  it('a cloud the PC cannot reach is "not delivered" (503); a cloud origin must be https', async () => {
    const { phoneKey, prove, proxiedFor, server } = await provenHub();
    await prove();
    server.offline = true;
    const relay = await proxiedFor(phoneKey);
    await expect(relay.push('dev-phone', await ops('dev-phone'))).rejects.toMatchObject({
      status: 503,
    });
    expect(() => checkCloudOrigin('http://cloud.test')).toThrow();
    expect(() => checkCloudOrigin('https://user:pw@cloud.test')).toThrow();
    expect(checkCloudOrigin('https://cloud.test/v1/')).toBe('https://cloud.test');
    expect(proxiedTarget(`${LAN_PROXY_PREFIX}/push`, '')).toMatchObject({ method: 'POST' });
    expect(proxiedTarget(`${LAN_PROXY_PREFIX}/constructor`, '')).toBeNull();
  });
});

describe('a cloud rekey restarts the local network under the new key (#128 review N14)', () => {
  it('the hub started under the new key starts a new epoch; tills on the new key keep in step; the old key is refused', async () => {
    const ph = await testPharmacy(['dev-pc', 'dev-phone']);
    const [pcKey, phoneKey] = ph.devices as [TestDevice, TestDevice];
    const store = memoryHubStore();
    const marks = memoryMarks();
    const nowhere = new Switchable(newHub(ph));
    nowhere.up = false;
    const hub1 = new Switchable(newHub(ph, { store, marks }));
    const pc = await till(ph, pcKey, hub1, nowhere);
    const phone = await till(ph, phoneKey, hub1, nowhere, T0 + 111);
    await seed(pc);
    await openShift(pc);
    await roundAll([pc, phone], 'lan');
    await roundAll([pc, phone], 'lan');
    await openShift(phone);
    await sell(phone, 'prod-a', 2);
    await roundAll([pc, phone], 'lan');
    await roundAll([pc, phone], 'lan');
    expect(await stock(pc, 'b-prod-a')).toBe(98);
    const oldEpoch = (await hub1.hub.heads()).epoch;

    // The pharmacy's key changes (a removal's handoff, on the cloud): the app starts the LAN again
    // under the new key, on the same hub file and the same ledgers.
    const syncKey = newSyncKey();
    const rekeyed: TestPharmacy = {
      ...ph,
      syncKey,
      kid: (await deriveSyncKeys(syncKey, ph.licence().licenceId)).kid,
    };
    hub1.up = false;
    const hub2 = new Switchable(newHub(rekeyed, { store, marks }));
    const pc2 = await till(rekeyed, pcKey, hub2, nowhere, T0 + 5_000, {}, {}, pc);
    const phone2 = await till(rekeyed, phoneKey, hub2, nowhere, T0 + 5_111, {}, {}, phone);
    // Same tills: their receipt numbers carry on.
    pc2.n = pc.n;
    phone2.n = phone.n;
    // Nothing sealed under the old key is served: a new, empty epoch.
    const fresh = await hub2.hub.heads();
    expect(fresh.epoch).not.toBe(oldEpoch);
    expect(fresh.devices).toEqual({});
    // Each till sends its own chain again under the new key, and they stay in step.
    await roundAll([pc2, phone2], 'lan');
    await roundAll([pc2, phone2], 'lan');
    await sell(phone2, 'prod-a', 3);
    await sell(pc2, 'prod-b', 1);
    await roundAll([pc2, phone2], 'lan');
    await roundAll([pc2, phone2], 'lan');
    for (const t of [pc2, phone2]) {
      expect(await stock(t, 'b-prod-a')).toBe(95);
      expect(await stock(t, 'b-prod-b')).toBe(99);
      expect(await t.lan.pendingCount()).toBe(0);
    }
    const heads = await hub2.hub.heads();
    expect(heads.devices['dev-phone']).toBeGreaterThan(0);
    expect(heads.devices['dev-pc']).toBeGreaterThan(0);
    // A till still on the old key is refused by the restarted hub: its proofs name the old key's
    // relay, so they do not verify (it pairs again).
    const phoneOld = await till(ph, phoneKey, new Switchable(hub2.hub), nowhere, T0 + 9_000);
    await expect(phoneOld.lan.syncOnce()).rejects.toMatchObject({
      status: 401,
      code: 'licence_invalid',
    });
    expect((await hub2.hub.heads()).epoch).toBe(heads.epoch);
  });
});
